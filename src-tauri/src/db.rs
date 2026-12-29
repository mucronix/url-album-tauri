use rusqlite::{Connection, Result, params};
use serde::Serialize;

use crate::importer::ParsedNode;

// ── Public data types returned to the frontend ─────────────────────────────

#[derive(Serialize)]
pub struct TreeNode {
    pub id:      i64,
    pub parent:  Option<i64>,
    pub kind:    String,
    pub title:   String,
    pub url:     Option<String>,
    pub thumb:   Option<String>,
    pub favicon: Option<String>,
    pub note:    Option<String>,
    pub created: Option<String>,
    pub visited:  Option<String>,
    pub sort_idx: i64,
    pub count:    i64,
    pub opener:   Option<String>,
}

#[derive(Serialize)]
pub struct Bookmark {
    pub id:     i64,
    pub title:  String,
    pub url:    String,
    pub thumb:  Option<String>,
    pub favicon: Option<String>,
    pub note:   Option<String>,
}

// ── Schema ──────────────────────────────────────────────────────────────────

pub fn init(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous  = FULL;
         PRAGMA wal_checkpoint(PASSIVE);
         CREATE TABLE IF NOT EXISTS nodes (
             id       INTEGER PRIMARY KEY AUTOINCREMENT,
             parent   INTEGER,
             kind     TEXT NOT NULL DEFAULT 'bookmark',
             title    TEXT NOT NULL,
             url      TEXT,
             thumb    TEXT,
             note     TEXT,
             created  TEXT,
             visited  TEXT,
             sort_idx INTEGER DEFAULT 0
         );
         CREATE INDEX IF NOT EXISTS idx_parent
             ON nodes (parent, kind, sort_idx);",
    )?;
    // Migration: add favicon column if absent (silent on existing DBs)
    conn.execute("ALTER TABLE nodes ADD COLUMN favicon TEXT", []).ok();
    // Migration: add soft-delete columns if absent
    conn.execute("ALTER TABLE nodes ADD COLUMN deleted INTEGER DEFAULT 0", []).ok();
    conn.execute("ALTER TABLE nodes ADD COLUMN deleted_parent INTEGER", []).ok();
    // Покрывающий индекс для `count` в tree_select: в idx_parent нет `deleted`,
    // и без него подзапрос читал строку таблицы на каждую ссылку (на 91 тыс.
    // ссылок — больше половины времени get_tree). Только после миграции `deleted`.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_parent_live ON nodes (parent, kind, deleted)", [],
    )?;
    // Открывать через: обработчик открытия для папки (NULL/ключ браузера/custom:путь)
    conn.execute("ALTER TABLE nodes ADD COLUMN opener TEXT", []).ok();
    // Служебная папка («Новые ссылки») — по признаку, не по названию: название
    // переводится и переименовывается. Признак один на базу — уникальный индекс.
    conn.execute("ALTER TABLE nodes ADD COLUMN role TEXT", []).ok();
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_role ON nodes (role) WHERE role IS NOT NULL", [],
    )?;
    mark_legacy_inbox(conn)?;

    // Дата создания: единый формат «ГГГГ-ММ-ДД чч:мм:сс»,
    // местное время) — строковый порядок совпадает с порядком дат, на этом
    // держится сортировка по дате. Старые значения из ua.dat переводятся.
    migrate_ua_created(conn)?;
    // Триггера даты НЕТ и быть не должно: само его наличие на таблице
    // удваивало время каждой вставки (импорт 91 тыс.: 1,9 → 4 с), даже когда
    // условие не срабатывало. Дату пишет каждый INSERT сам (now_sql!), а
    // тест every_insert_path_sets_created это сторожит. Сборка с триггером
    // успела открыть часть баз — убираем его оттуда.
    conn.execute_batch("DROP TRIGGER IF EXISTS nodes_created_default;")?;
    Ok(())
}

/// Узлы, чьего родителя в базе больше нет, вместе с содержимым — в корзину:
/// их оставляло прежнее удаление папки клавишей Del после очистки корзины.
/// Родитель, лежащий в корзине, в базе есть — такие узлы не трогаются.
/// Возвращает число перенесённых; нечего переносить — базу не пишет.
pub fn orphans_to_trash(conn: &Connection) -> Result<usize> {
    let roots: Vec<i64> = conn.prepare(
        "SELECT id FROM nodes n WHERE parent IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM nodes p WHERE p.id = n.parent)")?
        .query_map([], |r| r.get(0))?
        .collect::<Result<_>>()?;
    if roots.is_empty() { return Ok(0); }
    let roots = roots.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(",");
    conn.execute_batch("BEGIN")?;
    let res = conn.execute(&format!(
        "WITH RECURSIVE sub(id) AS (
             SELECT id FROM nodes WHERE id IN ({roots})
             UNION
             SELECT n.id FROM nodes n JOIN sub s ON n.parent = s.id
         )
         UPDATE nodes SET deleted = 1 WHERE id IN (SELECT id FROM sub) AND COALESCE(deleted, 0) = 0"), [])
        .and_then(|n| conn.execute(&format!(
            "UPDATE nodes SET deleted = 1, deleted_parent = NULL, parent = NULL WHERE id IN ({roots})"), [])
            .map(|_| n));
    match res {
        Ok(n)  => { conn.execute_batch("COMMIT")?; Ok(n) }
        Err(e) => { conn.execute_batch("ROLLBACK").ok(); Err(e) }
    }
}

/// Значение `role` у служебной папки.
pub const ROLE_INBOX: &str = "inbox";

/// Название служебной папки в базах до колонки `role` — по нему такие базы
/// отмечаются (`mark_legacy_inbox`). Не переводится: те базы заводились по-русски.
const LEGACY_INBOX_TITLE: &str = "Новые ссылки";   // i18n: не переводится — легаси: так называлась служебная папка старых баз

/// База до колонки `role`: служебной считалась живая корневая папка «Новые
/// ссылки», первая по id (так искал find_or_create_inbox_folder). Ей и ставим
/// признак — только если его нет ни у кого: иначе (служебную переименовали,
/// перенесли, удалили в корзину) папка человека с тем же названием стала бы
/// служебной при каждом открытии.
fn mark_legacy_inbox(conn: &Connection) -> Result<()> {
    conn.execute(
        "UPDATE nodes SET role = ?1
         WHERE NOT EXISTS (SELECT 1 FROM nodes WHERE role = ?1)
           AND id = (SELECT MIN(id) FROM nodes
                     WHERE kind = 'folder' AND title = ?2 AND parent IS NULL
                       AND COALESCE(deleted, 0) = 0)",
        params![ROLE_INBOX, LEGACY_INBOX_TITLE],
    )?;
    Ok(())
}

/// Дата старого URL-Album (ua.dat): `ДДММГГччммсс`, 12 цифр, век 20xx —
/// так её читал прежний parseUADate. Перевод в «ГГГГ-ММ-ДД чч:мм:сс»;
/// не такая строка или невозможные числа — None (значение не трогаем).
pub fn ua_date_to_iso(s: &str) -> Option<String> {
    let s = s.trim();
    if s.len() != 12 || !s.bytes().all(|b| b.is_ascii_digit()) { return None; }
    let n = |i: usize| s[i..i + 2].parse::<u32>().unwrap();
    let (dd, mm, yy, h, mi, sec) = (n(0), n(2), n(4), n(6), n(8), n(10));
    if !(1..=31).contains(&dd) || !(1..=12).contains(&mm) || h > 23 || mi > 59 || sec > 59 {
        return None;
    }
    Some(format!("20{yy:02}-{mm:02}-{dd:02} {h:02}:{mi:02}:{sec:02}"))
}

/// Перевод уже лежащих в базе дат ua.dat. Повторный запуск ничего не меняет:
/// переведённое значение под шаблон 12 цифр больше не подходит.
fn migrate_ua_created(conn: &Connection) -> Result<()> {
    let old: Vec<(i64, String)> = {
        let mut st = conn.prepare(
            "SELECT id, created FROM nodes
             WHERE length(created) = 12 AND created NOT GLOB '*[^0-9]*'")?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<Vec<_>>>()?;
        rows
    };
    if old.is_empty() { return Ok(()); }
    conn.execute_batch("BEGIN")?;
    let res = (|| -> Result<()> {
        for (id, s) in &old {
            if let Some(iso) = ua_date_to_iso(s) {
                conn.execute("UPDATE nodes SET created = ?1 WHERE id = ?2", params![iso, id])?;
            }
        }
        Ok(())
    })();
    match res {
        Ok(())  => conn.execute_batch("COMMIT"),
        Err(e)  => { conn.execute_batch("ROLLBACK").ok(); Err(e) }
    }
}

/// ORDER BY для сортировки по полю: ссылки без даты — в конце при обоих
/// направлениях (NULL в SQLite меньше любого значения и при DESC ушёл бы
/// наверх; прежний COALESCE(created,'zzzz') — наоборот).
pub fn sort_order_sql(by: &str, desc: bool) -> String {
    let dir = if desc { "DESC" } else { "ASC" };
    match by {
        "url"     => format!("COALESCE(url, '') {dir}"),
        "created" => format!("(created IS NULL), created {dir}"),
        _         => format!("title {dir}"),
    }
}

#[derive(Serialize)]
pub struct SearchResult {
    pub id:     i64,
    pub parent: Option<i64>,
    pub kind:   String,
    pub title:  String,
    pub url:    String,
    pub thumb:  Option<String>,
    pub favicon: Option<String>,
    pub note:   Option<String>,
}

// ── Queries ─────────────────────────────────────────────────────────────────

pub fn is_empty(conn: &Connection) -> bool {
    conn.query_row("SELECT COUNT(*) FROM nodes", [], |r| r.get::<_, i64>(0))
        .unwrap_or(0)
        == 0
}

// Один SELECT и одно сопоставление полей на get_tree, get_nodes и get_trash:
// точечное обновление в JS берёт узел из get_nodes и обязано получить его
// ровно таким, каким его отдала бы полная перезагрузка. `count` — число
// ссылок непосредственно в папке, живых или (для корзины) удалённых.
fn tree_select(trash: bool) -> String {
    let child_deleted = if trash { "b.deleted = 1" } else { "(b.deleted IS NULL OR b.deleted = 0)" };
    format!(
        "SELECT id, parent, kind, title, url, thumb, note, created, visited, favicon, sort_idx,
                CASE WHEN kind = 'folder'
                     THEN (SELECT COUNT(*) FROM nodes b
                           WHERE b.parent = nodes.id AND b.kind = 'bookmark'
                             AND {child_deleted})
                     ELSE 0
                END AS count,
                opener
         FROM nodes"
    )
}

fn tree_node_from_row(row: &rusqlite::Row) -> rusqlite::Result<TreeNode> {
    Ok(TreeNode {
        id:      row.get(0)?,
        parent:  row.get(1)?,
        kind:    row.get(2)?,
        title:   row.get(3)?,
        url:     row.get(4)?,
        thumb:   row.get(5)?,
        note:    row.get(6)?,
        created: row.get(7)?,
        // В базе visited лежит как в ua.dat (ДДММГГччммсс) — в UI отдаём в общем
        // формате, чтобы показ шёл через тот же formatCreated. Неразобранное — как есть.
        visited: row.get::<_, Option<String>>(8)?
                    .map(|v| ua_date_to_iso(&v).unwrap_or(v)),
        favicon:  row.get(9)?,
        sort_idx: row.get(10)?,
        count:    row.get(11)?,
        opener:   row.get(12)?,
    })
}

/// Записать имя нового снимка. `visited` из ua.dat обнуляется тем же запросом:
/// UI показывает её как дату рисунка, и после пересъёма она осталась бы от
/// старого снимка — дальше дата рисунка берётся из времени файла.
pub fn set_thumb(conn: &Connection, id: i64, filename: &str) -> Result<usize> {
    conn.execute(
        "UPDATE nodes SET thumb = ?1, visited = NULL WHERE id = ?2",
        params![filename, id],
    )
}

pub fn get_tree(conn: &Connection) -> Result<Vec<TreeNode>> {
    let mut stmt = conn.prepare(&format!(
        "{} WHERE (deleted IS NULL OR deleted = 0) ORDER BY sort_idx, id",
        tree_select(false)
    ))?;
    let result: rusqlite::Result<Vec<TreeNode>> = stmt.query_map([], tree_node_from_row)?.collect();
    result
}

/// Узлы по списку id — для точечного обновления без get_tree. Удалённые и
/// несуществующие пропускаются, порядок — как в `ids`.
pub fn get_nodes(conn: &Connection, ids: &[i64]) -> Result<Vec<TreeNode>> {
    use rusqlite::OptionalExtension;
    let mut stmt = conn.prepare(&format!(
        "{} WHERE id = ?1 AND (deleted IS NULL OR deleted = 0)",
        tree_select(false)
    ))?;
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        if let Some(n) = stmt.query_row([id], tree_node_from_row).optional()? {
            out.push(n);
        }
    }
    Ok(out)
}

pub fn get_trash(conn: &Connection) -> Result<Vec<TreeNode>> {
    let mut stmt = conn.prepare(&format!(
        "{} WHERE deleted = 1 ORDER BY sort_idx, id",
        tree_select(true)
    ))?;
    let result: rusqlite::Result<Vec<TreeNode>> = stmt.query_map([], tree_node_from_row)?.collect();
    result
}

/// Заметка пишется как есть — отступы, пустые строки, пробелы по краям;
/// только строка из одних пробелов становится NULL (как в update_bookmark).
/// Возвращает число изменённых строк: 0 — такой ссылки уже нет.
pub fn update_note(conn: &Connection, id: i64, note: &str) -> Result<usize> {
    let val: Option<&str> = if note.trim().is_empty() { None } else { Some(note) };
    conn.execute("UPDATE nodes SET note = ?1 WHERE id = ?2", params![val, id])
}

/// Одиночные вставки — окно «Новая ссылка», новая папка, быстрый путь
/// расширения, папка «Новые ссылки». Здесь, а не в main.rs, чтобы дату
/// создания сторожил тот же тест, что и импорты. Узел встаёт в конец:
/// `MAX(sort_idx) + 1` по всем детям родителя (у корня — и по корзине, как
/// было в командах).
pub fn insert_folder(conn: &Connection, parent: Option<i64>, title: &str) -> Result<i64> {
    conn.execute(
        "INSERT INTO nodes (parent, kind, title, sort_idx, created)
         VALUES (?1, 'folder', ?2,
                 (SELECT COALESCE(MAX(sort_idx), -1) + 1 FROM nodes WHERE parent IS ?1),
                 datetime('now', 'localtime'))",
        params![parent, title],
    )?;
    Ok(conn.last_insert_rowid())
}

pub fn insert_bookmark(
    conn: &Connection, parent: Option<i64>, title: &str, url: &str, note: Option<&str>,
) -> Result<i64> {
    conn.execute(
        "INSERT INTO nodes (parent, kind, title, url, note, sort_idx, created)
         VALUES (?1, 'bookmark', ?2, ?3, ?4,
                 (SELECT COALESCE(MAX(sort_idx), -1) + 1 FROM nodes WHERE parent IS ?1),
                 datetime('now', 'localtime'))",
        params![parent, title, url, note],
    )?;
    Ok(conn.last_insert_rowid())
}

/// Живая ссылка с тем же адресом — для проверки дубля при добавлении из
/// расширения. Правило то же, что у окна «Новая ссылка» (`noDuplicateUrls`
/// в app.js): точное совпадение адреса после обрезки пробелов, только не в
/// корзине. Несколько совпадений — первое по id.
pub struct UrlHit {
    pub id:           i64,
    pub folder_title: Option<String>,  // None — ссылка в корне
}

pub fn find_live_bookmark_by_url(conn: &Connection, url: &str) -> Result<Option<UrlHit>> {
    use rusqlite::OptionalExtension;
    conn.query_row(
        "SELECT b.id, f.title
         FROM nodes b LEFT JOIN nodes f ON f.id = b.parent
         WHERE b.kind = 'bookmark' AND b.url = ?1
           AND (b.deleted IS NULL OR b.deleted = 0)
         ORDER BY b.id LIMIT 1",
        params![url.trim()],
        |r| Ok(UrlHit { id: r.get(0)?, folder_title: r.get(1)? }),
    ).optional()
}

/// «Открывать через…» корневой папки, в которой лежит узел: путь к exe либо
/// `None` (не задано, пусто, узел в корне или в корзине). Правило то же, что у
/// `resolveOpenerForNode` в app.js, — подъём по `parent` до папки с
/// `parent IS NULL`. Нужен снимку: тот идёт из Rust мимо JS (расширение).
pub fn root_opener(conn: &Connection, id: i64) -> Result<Option<String>> {
    use rusqlite::OptionalExtension;
    // Глубина ограничена на случай цикла в parent: штатно его не бывает
    // (move_node проверяет), но рекурсивный CTE на цикле не остановится сам.
    let opener: Option<Option<String>> = conn.query_row(
        "WITH RECURSIVE up(id, parent, kind, opener, depth) AS (
             SELECT id, parent, kind, opener, 0 FROM nodes WHERE id = ?1
             UNION ALL
             SELECT n.id, n.parent, n.kind, n.opener, up.depth + 1
             FROM nodes n JOIN up ON n.id = up.parent
             WHERE up.depth < 1000
         )
         SELECT opener FROM up WHERE parent IS NULL AND kind = 'folder' LIMIT 1",
        params![id],
        |r| r.get(0),
    ).optional()?;
    Ok(opener.flatten().filter(|s| !s.trim().is_empty()))
}

pub fn get_bookmarks(conn: &Connection, folder_id: i64) -> Result<Vec<Bookmark>> {
    let mut stmt = conn.prepare(
        "SELECT id, title, url, thumb, note, favicon
         FROM nodes
         WHERE kind = 'bookmark' AND parent = ?1
         ORDER BY sort_idx, id",
    )?;
    let result: rusqlite::Result<Vec<Bookmark>> = stmt.query_map(params![folder_id], |row| {
        Ok(Bookmark {
            id:     row.get(0)?,
            title:  row.get(1)?,
            url:    row.get::<_, Option<String>>(2)?.unwrap_or_default(),
            thumb:  row.get(3)?,
            note:   row.get(4)?,
            favicon: row.get(5)?,
        })
    })?.collect();
    result
}

/// Буквы сравниваются без регистра, кириллица тоже: `LIKE` в SQLite умеет это
/// только для латиницы, поэтому отбор идёт здесь. Корзина не показывается.
pub fn search_bookmarks(
    conn: &Connection,
    query: &str,
    by_title: bool,
    by_url: bool,
    by_note: bool,
) -> Result<Vec<SearchResult>> {
    // Строчные буквы; русские — отдельной веткой, `to_lowercase` ищет по таблице
    // и на большой базе удваивает время поиска. Буфер один на все строки.
    fn fold(mut s: &str, buf: &mut String) {
        buf.clear();
        loop {
            let n = s.bytes().position(|b| b >= 0x80).unwrap_or(s.len());
            let from = buf.len();
            buf.push_str(&s[..n]);
            buf[from..].make_ascii_lowercase();
            s = &s[n..];
            let Some(c) = s.chars().next() else { return };
            match c {
                '\u{430}'..='\u{44f}' => buf.push(c),   // а–я
                '\u{410}'..='\u{42f}' => buf.extend(char::from_u32(c as u32 + 0x20)),
                _ => buf.extend(c.to_lowercase()),
            }
            s = &s[c.len_utf8()..];
        }
    }
    let mut needle = String::new();
    fold(query, &mut needle);
    // Латинский запрос: русские буквы переводить незачем. Русский запрос:
    // в чисто латинской строке (почти все адреса) его быть не может.
    let latin = needle.is_ascii();

    let mut stmt = conn.prepare(
        "SELECT id, parent, kind, title, url, thumb, note, favicon
         FROM nodes WHERE deleted IS NULL OR deleted = 0",
    )?;
    let mut rows = stmt.query([])?;
    let mut buf = String::new();
    let mut found = Vec::new();
    while let Some(row) = rows.next()? {
        let mut has = |col: usize| -> Result<bool> {
            let rusqlite::types::ValueRef::Text(s) = row.get_ref(col)? else { return Ok(false) };
            let s = std::str::from_utf8(s).unwrap_or("");
            if latin {
                buf.clear();
                buf.push_str(s);
                buf.make_ascii_lowercase();
            } else if s.is_ascii() {
                return Ok(false);
            } else {
                fold(s, &mut buf);
            }
            Ok(buf.contains(&needle))
        };
        // Папки — всегда по названию, ссылки — по выбранным полям.
        let hit = if row.get_ref(2)?.as_str()? == "folder" { has(3)? } else {
            (by_title && has(3)?) || (by_url && has(4)?) || (by_note && has(6)?)
        };
        if hit {
            found.push(SearchResult {
                id:      row.get(0)?,
                parent:  row.get(1)?,
                kind:    row.get(2)?,
                title:   row.get(3)?,
                url:     row.get::<_, Option<String>>(4)?.unwrap_or_default(),
                thumb:   row.get(5)?,
                note:    row.get(6)?,
                favicon: row.get(7)?,
            });
        }
    }
    found.sort_by(|a, b| (a.kind != "folder", &a.title, a.id).cmp(&(b.kind != "folder", &b.title, b.id)));
    Ok(found)
}

// ── Export helpers ───────────────────────────────────────────────────────────

struct ExportNode {
    id:     i64,
    parent: Option<i64>,
    kind:   String,
    title:  String,
    url:    Option<String>,
    note:   Option<String>,
    /// created в секундах Unix для ADD_DATE экспорта HTML. Перевод из
    /// местного времени — в SQL (strftime('%s', created, 'utc')); нет даты
    /// или она не в нашем формате — None, и атрибут не пишется вовсе.
    add_date: Option<i64>,
}

/// Поддерево папки для экспорта. Колонки `thumb` здесь больше нет — её читал
/// только удалённый `export_sync`. При правке списка колонок помнить про сдвиг
/// индексов в `r.get(N)`: на этом уже горел `sort_idx`, и заметка молча
/// заполнялась бы именем файла картинки.
fn get_subtree(conn: &Connection, folder_id: i64) -> Result<Vec<ExportNode>> {
    let mut stmt = conn.prepare(
        "WITH RECURSIVE sub(id, parent, kind, title, url, note, sort_idx, created) AS (
             SELECT id, parent, kind, title, url, note, sort_idx, created
             FROM nodes WHERE id = ?1
             UNION ALL
             SELECT n.id, n.parent, n.kind, n.title, n.url, n.note, n.sort_idx, n.created
             FROM nodes n JOIN sub s ON n.parent = s.id
         )
         SELECT id, parent, kind, title, url, note,
                CAST(strftime('%s', created, 'utc') AS INTEGER)
         FROM sub ORDER BY sort_idx, id",
    )?;
    let result: Result<Vec<ExportNode>> = stmt.query_map(params![folder_id], export_node)?.collect();
    result
}

/// Все живые узлы коллекции; колонки — те же, что в `get_subtree`.
fn get_live(conn: &Connection) -> Result<Vec<ExportNode>> {
    let mut stmt = conn.prepare(
        "SELECT id, parent, kind, title, url, note,
                CAST(strftime('%s', created, 'utc') AS INTEGER)
         FROM nodes WHERE deleted IS NULL OR deleted = 0 ORDER BY sort_idx, id",
    )?;
    let result: Result<Vec<ExportNode>> = stmt.query_map([], export_node)?.collect();
    result
}

fn export_node(r: &rusqlite::Row) -> Result<ExportNode> {
    Ok(ExportNode {
        id:     r.get(0)?,
        parent: r.get(1)?,
        kind:   r.get(2)?,
        title:  r.get(3)?,
        url:    r.get(4)?,
        note:   r.get(5)?,
        // Дописано В КОНЕЦ: индексы 0–5 не сдвигаются
        add_date: r.get(6)?,
    })
}

///  ADD_DATE="…" для экспорта; без даты — пусто, атрибута нет совсем.
fn html_add_date_attr(n: &ExportNode) -> String {
    n.add_date.map(|s| format!(" ADD_DATE=\"{s}\"")).unwrap_or_default()
}

/// Дети по родителю: поиск детей перебором всей базы на каждую папку — это
/// «папки × база», на больших коллекциях секунды.
type ByParent<'a> = std::collections::HashMap<Option<i64>, Vec<&'a ExportNode>>;

fn by_parent(nodes: &[ExportNode]) -> ByParent<'_> {
    let mut map = ByParent::new();
    for n in nodes { map.entry(n.parent).or_default().push(n); }
    map
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn html_folder(nodes: &ByParent, parent: Option<i64>, depth: usize) -> String {
    let indent = "    ".repeat(depth);
    let mut out = String::new();
    for n in nodes.get(&parent).into_iter().flatten() {
        let (date, title) = (html_add_date_attr(n), html_escape(&n.title));
        if n.kind == "folder" {
            out.push_str(&format!("{indent}<DT><H3{date}>{title}</H3>\n{indent}<DL><p>\n"));
            out.push_str(&html_folder(nodes, Some(n.id), depth + 1));
            out.push_str(&format!("{indent}</DL><p>\n"));
        } else if let Some(ref url) = n.url {
            out.push_str(&format!("{indent}<DT><A HREF=\"{}\"{date}>{title}</A>\n", html_escape(url)));
        }
    }
    out
}

fn html_page(nodes: &[ExportNode], parent: Option<i64>, title: &str) -> String {
    let title = html_escape(title);
    let body = html_folder(&by_parent(nodes), parent, 1);
    format!(
        "<!DOCTYPE NETSCAPE-Bookmark-file-1>\n\
        <META HTTP-EQUIV=\"Content-Type\" CONTENT=\"text/html; charset=UTF-8\">\n\
        <TITLE>{title}</TITLE>\n<H1>{title}</H1>\n<DL><p>\n{body}</DL>\n"
    )
}

pub fn export_html(conn: &Connection, folder_id: i64) -> Result<String> {
    let nodes = get_subtree(conn, folder_id)?;
    let root = nodes.iter().find(|n| n.id == folder_id).map(|n| n.title.as_str()).unwrap_or("Bookmarks");
    Ok(html_page(&nodes, Some(folder_id), root))
}

/// Вся коллекция: папки верхнего уровня и ссылки в корне, без корзины.
pub fn export_all_html(conn: &Connection, title: &str) -> Result<String> {
    Ok(html_page(&get_live(conn)?, None, title))
}

fn txt_folder(nodes: &ByParent, parent: Option<i64>, depth: usize, note_label: &str) -> String {
    let prefix = "  ".repeat(depth);
    let mut out = String::new();
    for n in nodes.get(&parent).into_iter().flatten() {
        if n.kind == "folder" {
            out.push_str(&format!("{prefix}[{}]\n", n.title));
            out.push_str(&txt_folder(nodes, Some(n.id), depth + 1, note_label));
        } else if let Some(ref url) = n.url {
            out.push_str(&format!("{prefix}{} - {url}\n", n.title));
            if let Some(ref note) = n.note {
                // Первая строка заметки — как раньше, продолжение пишется
                // с отступом ГЛУБЖЕ самой заметки. Прежде `note` подставлялся
                // одной подстановкой, и перенос внутри выносил хвост в нулевую
                // колонку: при обратном разборе он становился мусором, а заодно
                // сбрасывал контекст папок (последнее починено в `c8570f6`).
                let mut parts = note.split('\n').map(|l| l.trim_end_matches('\r'));
                if let Some(first) = parts.next() {
                    out.push_str(&format!("{prefix}  {note_label} {first}\n"));
                    for cont in parts {
                        out.push_str(&format!("{prefix}    {cont}\n"));
                    }
                }
            }
        }
    }
    out
}

/// `note_label` — метка заметки на языке интерфейса (`txt.note_label`);
/// разбор узнаёт метки всех вшитых языков (`i18n::note_labels`).
pub fn export_txt(conn: &Connection, folder_id: i64, note_label: &str) -> Result<String> {
    let nodes = get_subtree(conn, folder_id)?;
    let root = nodes.iter().find(|n| n.id == folder_id).map(|n| n.title.as_str()).unwrap_or("");
    let body = txt_folder(&by_parent(&nodes), Some(folder_id), 0, note_label);
    Ok(format!("[{root}]\n{body}"))
}

/// Вся коллекция без корзины. Файл этого формата обязан начинаться с папки,
/// поэтому всё лежит в общей папке `title`.
pub fn export_all_txt(conn: &Connection, title: &str, note_label: &str) -> Result<String> {
    let body = txt_folder(&by_parent(&get_live(conn)?), None, 0, note_label);
    Ok(format!("[{title}]\n{body}"))
}

// ── Import ───────────────────────────────────────────────────────────────────

/// Insert all parsed nodes into the database.
///
/// Папку с картинками сюда не передаём: импорт `ua.dat` работает с содержимым
/// (пишет строки в `nodes`), а файлы не копирует — в колонку `thumb` уходит имя
/// из самого `ua.dat`, и картинки появятся, только если человек сам скопировал
/// старую папку `Data` рядом с базой. Параметр был, но не использовался
/// (`_data_dir`), а его расчёт в двух командах импорта создавал две лишние
/// точки, где собирается путь к `Data` — при переходе на контейнеры
/// `ИмяБазы_Data` их пришлось бы отличать от настоящих: эти считали папку
/// рядом с ИСХОДНЫМ файлом, а не рядом с базой.
pub fn import(conn: &Connection, nodes: &[ParsedNode], dest_parent: Option<i64>) -> Result<usize> {
    conn.execute_batch("BEGIN")?;

    // Stack of (depth, parent_id). Sentinel: depth=-1, dest_parent (None = root).
    let mut stack: Vec<(i64, Option<i64>)> = vec![(-1, dest_parent)];
    let mut count = 0usize;

    for (sort_idx, node) in nodes.iter().enumerate() {
        let d = node.depth as i64;

        // Pop entries that are at the same depth or deeper
        while stack
            .last()
            .map(|(sd, _)| *sd >= d)
            .unwrap_or(false)
        {
            stack.pop();
        }

        let parent_id = stack.last().and_then(|(_, pid)| *pid);

        let thumb = node.thumb.as_deref().map(|name| name.to_string());

        conn.execute(
            "INSERT INTO nodes
                 (parent, kind, title, url, thumb, note, created, visited, sort_idx)
             VALUES (?1,?2,?3,?4,?5,?6,COALESCE(?7, datetime('now', 'localtime')),?8,?9)",
            params![
                parent_id,
                if node.is_folder { "folder" } else { "bookmark" },
                node.title,
                node.url,
                thumb,
                node.note,
                // Дата ua.dat — сразу в общем формате; неразобранная остаётся как есть
                node.created.as_deref().map(|c| ua_date_to_iso(c).unwrap_or_else(|| c.to_string())),
                node.visited,
                sort_idx as i64,
            ],
        )?;

        let new_id = conn.last_insert_rowid();
        count += 1;

        if node.is_folder {
            stack.push((d, Some(new_id)));
        }
    }

    conn.execute_batch("COMMIT")?;
    Ok(count)
}

// ── HTML / TXT / Sync importers ──────────────────────────────────────────────

/// Имена для кодов 160–255 по порядку (Latin-1), как в HTML.
const LATIN1_ENTITIES: &str = "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr \
    deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest \
    Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml \
    ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig \
    agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml \
    eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";

fn html_entity(name: &str) -> Option<char> {
    if let Some(num) = name.strip_prefix('#') {
        let code = match num.strip_prefix(['x', 'X']) {
            Some(hex) => u32::from_str_radix(hex, 16).ok()?,
            None      => num.parse().ok()?,
        };
        return char::from_u32(code).filter(|c| *c != '\0');
    }
    Some(match name {
        "amp" => '&', "lt" => '<', "gt" => '>', "quot" => '"', "apos" => '\'',
        "ndash" => '–', "mdash" => '—', "hellip" => '…', "bull" => '•', "trade" => '™', "euro" => '€',
        "lsquo" => '‘', "rsquo" => '’', "sbquo" => '‚', "ldquo" => '“', "rdquo" => '”', "bdquo" => '„',
        "lsaquo" => '‹', "rsaquo" => '›', "larr" => '←', "rarr" => '→', "ensp" | "emsp" | "thinsp" => ' ',
        _ => char::from_u32(160 + LATIN1_ENTITIES.split_whitespace().position(|n| n == name)? as u32)?,
    })
}

/// Один проход: `&amp;lt;` — это текст «&lt;», а не «<». Без `;` — не сущность,
/// иначе в адресе `?a=1&copy=2` пропала бы часть.
fn html_unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp..];
        let len = rest[1..].find(|c: char| !(c.is_ascii_alphanumeric() || c == '#')).map(|n| n + 1);
        match len.filter(|&n| rest[n..].starts_with(';')).and_then(|n| Some((n, html_entity(&rest[1..n])?))) {
            Some((n, c)) => { out.push(c); rest = &rest[n + 1..]; }
            None         => { out.push('&'); rest = &rest[1..]; }
        }
    }
    out + rest
}

// ── Даты источника при импорте ───────────────────────────────────────────────
// Все форматы сводятся к секундам Unix (UTC), дальше — одно выражение в SQL:
// COALESCE(datetime(?, 'unixepoch', 'localtime'), datetime('now', 'localtime')).
// Вне 01.01.1990–01.01.2100 — не дата (нет атрибута, ноль, мусор, другая
// единица измерения): получает время импорта, а не 1970 и не 1601.
// Миллисекунды не угадываем — уходят за 2100 год и отсекаются.
const UNIX_MIN: i64 = 631_152_000;    // 1990-01-01 00:00:00 UTC
const UNIX_MAX: i64 = 4_102_444_800;  // 2100-01-01 00:00:00 UTC

fn valid_unix(secs: i64) -> Option<i64> {
    (UNIX_MIN..UNIX_MAX).contains(&secs).then_some(secs)
}

/// Конец открывающего тега — `>` вне кавычек. Кавычка открывается только
/// сразу после `=`: в старых выгрузках кавычки в адресах не экранированы.
fn html_tag_end(tag: &str) -> Option<usize> {
    let (mut quote, mut prev) = (None, b' ');
    for (i, b) in tag.bytes().enumerate() {
        match quote {
            Some(q) => if b == q { quote = None },
            None if b == b'>' => return Some(i),
            None => if prev == b'=' && (b == b'"' || b == b'\'') { quote = Some(b) },
        }
        prev = b;
    }
    tag.find('>')
}

/// Значение атрибута открывающего тега (`tag` — от `<` до `>`, без него).
fn html_attr<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let mut rest = &tag[tag.find(|c: char| c.is_ascii_whitespace())?..];
    loop {
        rest = rest.trim_start();
        if rest.is_empty() { return None; }
        let end = rest.find(|c: char| c == '=' || c.is_ascii_whitespace()).unwrap_or(rest.len());
        let key = &rest[..end];
        rest = rest[end..].trim_start();
        let Some(val) = rest.strip_prefix('=') else {
            continue;
        };
        let val = val.trim_start();
        let (value, tail) = match val.chars().next() {
            Some(q @ ('"' | '\'')) => val[1..].split_once(q).unwrap_or((&val[1..], "")),
            _ => val.split_at(val.find(|c: char| c.is_ascii_whitespace()).unwrap_or(val.len())),
        };
        if key.eq_ignore_ascii_case(name) { return Some(value); }
        rest = tail;
    }
}

/// `ADD_DATE="секунды"` тега `<A …>` или `<H3 …>`.
fn html_add_date(tag: &str) -> Option<i64> {
    valid_unix(html_attr(tag, "add_date")?.trim().parse::<i64>().ok()?)
}

/// Chromium `date_added`: микросекунды от 01.01.1601 UTC, строкой или числом.
fn chromium_date(v: &serde_json::Value) -> Option<i64> {
    const EPOCH_1601_TO_1970: i64 = 11_644_473_600;
    let us: i64 = match v {
        serde_json::Value::String(s) => s.trim().parse().ok()?,
        serde_json::Value::Number(n) => n.as_i64()?,
        _ => return None,
    };
    valid_unix(us / 1_000_000 - EPOCH_1601_TO_1970)
}

/// Firefox `moz_bookmarks.dateAdded`: микросекунды Unix.
fn firefox_date(us: Option<i64>) -> Option<i64> {
    valid_unix(us? / 1_000_000)
}

/// Текст элемента, начатого в `from`, и позиция после него. Закрывающий тег не
/// нашёлся до следующего такого же элемента — текст кончается на строке или теге.
/// `lower` — та же строка в нижнем регистре ASCII, позиции байтов совпадают.
fn html_text<'a>(html: &'a str, lower: &str, from: usize, name: &str) -> (&'a str, usize) {
    let end = lower[from..].find(&format!("</{name}")).map(|n| from + n)
        .filter(|&end| !lower[from..end].contains(&format!("<{name} ")))
        .unwrap_or_else(|| lower[from..].find(['<', '\n']).map_or(html.len(), |n| from + n));
    (&html[from..end], end)
}

/// Разбор идёт по тегам, а не по строкам: файл бывает записан одной строкой.
pub fn import_html(conn: &Connection, html: &str, dest_parent: Option<i64>) -> Result<usize> {
    let tx = conn.unchecked_transaction()?;
    let lower = html.to_ascii_lowercase();
    let mut folder_stack: Vec<Option<i64>> = Vec::new();
    let mut pending_folder: Option<i64> = None;
    let mut sort_counters: std::collections::HashMap<Option<i64>, i64> = std::collections::HashMap::new();
    let mut count = 0usize;
    let mut pos = 0usize;

    while let Some(start) = lower[pos..].find('<').map(|n| pos + n) {
        if lower[start..].starts_with("<!--") {
            pos = lower[start..].find("-->").map_or(start + 4, |n| start + n + 3);
            continue;
        }
        pos = start + 1;
        let name_len = lower[pos..].find(|c: char| !(c.is_ascii_alphanumeric() || c == '/')).unwrap_or(lower.len() - pos);
        let name = &lower[pos..pos + name_len];
        let parent = folder_stack.last().copied().flatten().or(dest_parent);
        match name {
            "dl"  => folder_stack.push(pending_folder.take().or(parent)),
            "/dl" => { folder_stack.pop(); }
            "h3" | "a" => {
                let Some(tag_end) = html_tag_end(&html[start..]).map(|n| start + n) else { continue };
                let tag = &html[start..tag_end];
                let url = html_attr(tag, "href").map(|u| html_unescape(u.trim()));
                if name == "a" && url.is_none() { continue; }
                let (text, next) = html_text(html, &lower, tag_end + 1, name);
                pos = next;
                let title = html_unescape(text.trim());
                let idx = sort_counters.entry(parent).or_insert(0);
                conn.execute(
                    "INSERT INTO nodes (parent, kind, title, url, sort_idx, created) VALUES (?1, ?2, ?3, ?4, ?5,
                     COALESCE(datetime(?6, 'unixepoch', 'localtime'), datetime('now', 'localtime')))",
                    params![parent, if name == "a" { "bookmark" } else { "folder" }, title,
                            if name == "a" { url } else { None }, *idx, html_add_date(tag)],
                )?;
                *idx += 1;
                count += 1;
                if name == "h3" { pending_folder = Some(conn.last_insert_rowid()); }
            }
            _ => {}
        }
    }
    tx.commit()?;
    Ok(count)
}

/// Итог разбора текстового файла. Возвращается наверх целиком: одно число
/// «вставлено N» не отличало «файл разобран полностью» от «половина строк
/// молча пропала» — а это ровно то, чем оборачивается неверно определённый
/// формат.
#[derive(Serialize, Default, Debug)]
pub struct TxtImportResult {
    pub folders: usize,
    pub links:   usize,
    /// Строки, не подошедшие ни под одно правило. Для списка ссылок всегда 0:
    /// там любая непустая строка по определению формата считается адресом.
    pub skipped: usize,
    /// Имя созданной папки-контейнера — только для ветки списка ссылок.
    /// `None`, когда контейнер не создавался (целевая папка была пуста) или
    /// когда разбирался наш экспорт: там имена берутся из самого файла.
    pub folder: Option<String>,
}

/// Наш ли это экспорт (`export_txt`) или простой список ссылок.
///
/// Основной признак — первая непустая строка в квадратных скобках: `export_txt`
/// всегда начинает файл с `[имя корневой папки]`, каким бы имя ни было.
/// Подстраховка на случай файла, у которого первую строку срезали руками:
/// где-то ниже встречается `[…]` или строка заметки.
///
/// ⚠️ Известное ограничение, чинить не будем: голый IPv6 без схемы первой
/// строкой (`[2001:db8::1]`) будет принят за наш формат. В списках ссылок так
/// не пишут — адрес идёт со схемой, а `http://[2001:db8::1]/` начинается
/// с `http`. Усложнять разбор ради этого случая дороже, чем он стоит.
///
/// Строка с меткой заметки — признак, только если стоит сразу под строкой
/// «Название - URL» и глубже её: так пишет экспорт. Простой список ссылок
/// со строкой «Note: проверить позже» иначе стал бы «нашим форматом» —
/// первая строка ушла бы в имя папки, адреса — в «не разобрано».
pub fn looks_like_our_txt(text: &str) -> bool {
    if let Some(first) = text.lines().map(str::trim).find(|l| !l.is_empty()) {
        if first.starts_with('[') && first.ends_with(']') { return true; }
    }
    let labels = crate::i18n::note_labels();
    let mut link_indent: Option<usize> = None;   // отступ предыдущей строки «Название - URL»
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() { continue; }
        let leading = line.len() - line.trim_start().len();
        if t.starts_with('[') && t.ends_with(']') { return true; }
        if link_indent.is_some_and(|li| leading > li) && strip_note_label(t, labels).is_some() { return true; }
        link_indent = t.contains(" - ").then_some(leading);
    }
    false
}

/// Текст заметки, если строка начинается с одной из меток: за меткой —
/// пробел или конец строки. Конец — это заметка с пустой первой строкой:
/// экспорт пишет «метка + пробел», а строка приходит сюда уже обрезанной.
/// Регистр точный: экспорт пишет метку ровно так.
fn strip_note_label<'a>(trimmed: &'a str, labels: &[String]) -> Option<&'a str> {
    labels.iter().find_map(|l| {
        let rest = trimmed.strip_prefix(l.as_str())?;
        if rest.is_empty() { Some(rest) } else { rest.strip_prefix(' ') }
    })
}

/// Свободное имя папки в этом родителе: `ссылки`, `ссылки (2)`, `ссылки (3)`…
/// Нумерация, а не время: два импорта в одну минуту дали бы одинаковое имя,
/// то есть время уникальности не гарантирует, а номер гарантирует.
/// `None` — потолок исчерпан; сказать об этом человеку честнее, чем подбирать
/// до бесконечности.
pub fn unique_folder_title(conn: &Connection, parent: Option<i64>, base: &str) -> Option<String> {
    let taken = |title: &str| -> bool {
        conn.query_row(
            "SELECT COUNT(*) FROM nodes WHERE parent IS ?1 AND kind='folder' AND title = ?2
             AND (deleted IS NULL OR deleted = 0)",
            params![parent, title], |r| r.get::<_, i64>(0),
        ).unwrap_or(0) > 0
    };
    if !taken(base) { return Some(base.to_string()); }
    (2..=99).map(|n| format!("{base} ({n})")).find(|t| !taken(t))
}

/// Пуста ли папка: ни ссылок, ни подпапок. Корзина не в счёт.
/// Папка, где лежат только подпапки, пустой НЕ считается — это раздел, и
/// высыпать в него ссылки значит менять его назначение без просьбы.
/// При ошибке запроса отвечаем «не пуста»: лишняя подпапка безобиднее, чем
/// ссылки, подсыпанные к чужому содержимому.
pub fn folder_is_empty(conn: &Connection, id: i64) -> bool {
    conn.query_row(
        "SELECT COUNT(*) FROM nodes WHERE parent IS ?1 AND (deleted IS NULL OR deleted = 0)",
        params![id], |r| r.get::<_, i64>(0),
    ).unwrap_or(1) == 0
}

/// Записать накопленную заметку в её ссылку и сбросить состояние.
///
/// Вынесено отдельно, потому что вызывается из ДВУХ мест: когда встретилась
/// строка, которая продолжением не является, и **после цикла** — заметка
/// в самом конце файла иначе потерялась бы целиком.
fn flush_note(conn: &Connection, ctx: &mut Option<(i64, usize, String)>) -> Result<()> {
    if let Some((bid, _, text)) = ctx.take() {
        conn.execute("UPDATE nodes SET note = ?1 WHERE id = ?2", params![text, bid])?;
    }
    Ok(())
}

/// Многострочные заметки поддержаны: продолжение пишется с отступом глубже
/// строки `Заметка: …` и при разборе приклеивается к ней (см. правило в теле
/// цикла). До этого `export_txt` подставлял заметку одной строкой, перенос
/// уходил в файл в нулевую колонку, хвост становился мусором или мусорной
/// ссылкой, а заодно сбрасывал контекст папок — портилась структура ниже
/// по файлу.
///
/// Старые выгрузки, где продолжение лежит в нулевой колонке, читаются
/// по-прежнему: структура цела (`c8570f6`), хвост уходит в `skipped` —
/// восстановить его нельзя, в таком файле он неотличим от постороннего текста.
pub fn import_txt(conn: &Connection, text: &str, dest_parent: Option<i64>) -> Result<TxtImportResult> {
    conn.execute_batch("BEGIN")?;
    let mut lines = text.lines();
    let mut res = TxtImportResult::default();
    let mut sort_counters: std::collections::HashMap<Option<i64>, i64> = std::collections::HashMap::new();

    // First non-empty line = root folder name
    let first = loop {
        match lines.next() {
            None => { conn.execute_batch("COMMIT")?; return Ok(res); }
            Some(l) if !l.trim().is_empty() => break l,
            _ => {}
        }
    };
    let root_title = {
        let t = first.trim();
        if t.starts_with('[') && t.ends_with(']') { &t[1..t.len()-1] } else { t }
    };
    // Корневая папка выгрузки встаёт В КОНЕЦ целевой, а не с нуля: иначе она
    // вклинивается между уже лежащими там записями (JS сортирует по sort_idx,
    // при равенстве по id). Тот же дефект чинили в импорте из другой базы.
    let c = sort_counters.entry(dest_parent).or_insert_with(|| next_sort_idx(conn, dest_parent));
    let rsi = *c; *c += 1;
    conn.execute(
        "INSERT INTO nodes (parent, kind, title, sort_idx, created) VALUES (?1, 'folder', ?2, ?3, datetime('now', 'localtime'))",
        params![dest_parent, root_title, rsi],
    )?;
    res.folders += 1;
    let root_id = conn.last_insert_rowid();

    // Stack: (depth, folder_id). Sentinel depth=-1.
    let mut stack: Vec<(i64, i64)> = vec![(-1, root_id)];
    // Последняя ссылка: (id, отступ её строки) — заметка приписывается ей.
    let mut last_link: Option<(i64, usize)> = None;
    let labels = crate::i18n::note_labels();
    // (id ссылки, отступ строки «Заметка: …», накопленный текст).
    let mut note_ctx: Option<(i64, usize, String)> = None;

    for line in lines {
        if line.trim().is_empty() { continue; }
        let leading = line.len() - line.trim_start().len();
        let trimmed = line.trim();

        // ── Продолжение заметки ───────────────────────────────────────────
        // Правило СТРОГО ПО ОТСТУПУ: строка глубже строки «Заметка: …» — это
        // её продолжение, что бы в ней ни было написано. Содержимое намеренно
        // не смотрим: иначе «цена - 100 рублей» внутри заметки снова станет
        // ссылкой, а «[в скобках]» — папкой. Формат на этом уже обжигался.
        // Сравнение идёт с отступом самой заметки, а не предыдущей строки,
        // поэтому продолжение с нарастающим отступом остаётся одной заметкой.
        //
        // Пустая строка внутри заметки не сохраняется: цикл отбрасывает пустые
        // строки до разбора. Решено сознательно (18.08.2026) — заметки
        // с пустыми строками редки, а поддержка требует отдельного состояния
        // «копим пустые до следующего содержательного» и разбора того, чем
        // пустая строка была: разделителем абзаца или концом заметки.
        // Это не упущение; менять — только с живым случаем на руках.
        if let Some((_, note_indent, buf)) = note_ctx.as_mut() {
            if leading > *note_indent {
                buf.push('\n');
                buf.push_str(trimmed);
                continue;
            }
        }
        // Строка не продолжение — заметка закончилась, записываем накопленное.
        flush_note(conn, &mut note_ctx)?;

        let depth = (leading / 2) as i64;

        // Вид строки определяется ДО того, как трогается стек: разделитель
        // ищется только там, где строка не папка и не заметка.
        //
        // Заметка — строка с меткой любого вшитого языка (файл с другого языка
        // читается целиком) под ссылкой. Глубже ссылки — заметка всегда: так
        // пишет экспорт, и « - » в её тексте ничего не значит. На глубине
        // ссылки — только без « - »: «Note: итоги - https://…» — это ссылка
        // с таким названием, а не заметка (раньше ссылка пропадала).
        // Метка раньше первой ссылки заметкой не считается — приписать некому.
        let is_folder = trimmed.starts_with('[') && trimmed.ends_with(']');
        let note = if is_folder { None } else {
            last_link.and_then(|(_, li)| {
                let text = strip_note_label(trimmed, labels)?;
                (leading > li || (leading == li && !trimmed.contains(" - "))).then_some(text)
            })
        };
        // Ссылка без названия выгружается как « - URL»: отступ на пробел больше
        // чётного, а после обрезки от разделителя остаётся «- ».
        let link = if is_folder || note.is_some() { None } else {
            trimmed.rfind(" - ").map(|p| (trimmed[..p].trim(), trimmed[p + 3..].trim())).or_else(|| {
                let url = trimmed.strip_prefix("- ")?.trim();
                (leading % 2 == 1 && (url.contains("://") || !url.contains(char::is_whitespace)))
                    .then_some(("", url))
            })
        };

        // Стек выталкивают ТОЛЬКО структурные строки — папка и ссылка.
        // Раньше это делала каждая непустая строка, до разбора: любая строка,
        // которую парсер не признал своей, сбрасывала контекст папок, и всё
        // последующее ложилось в корень. Хвост многострочной заметки — лишь
        // один из способов такую строку получить; случайный мусор в середине
        // файла ломал дерево точно так же, а по счётчику `skipped` отличить
        // безобидный мусор от сбежавшей ветки нельзя — цифра одна и та же.
        if is_folder || link.is_some() {
            while stack.len() > 1 && stack.last().map(|(d, _)| *d >= depth).unwrap_or(false) {
                stack.pop();
            }
        }
        let parent_id = stack.last().map(|(_, id)| *id).unwrap_or(root_id);

        if is_folder {
            let title = &trimmed[1..trimmed.len()-1];
            let c = sort_counters.entry(Some(parent_id)).or_insert(0);
            let si = *c; *c += 1;
            conn.execute(
                "INSERT INTO nodes (parent, kind, title, sort_idx, created) VALUES (?1, 'folder', ?2, ?3, datetime('now', 'localtime'))",
                params![parent_id, title, si],
            )?;
            res.folders += 1;
            stack.push((depth, conn.last_insert_rowid()));
            last_link = None;
        } else if let (Some(note), Some((bid, _))) = (note, last_link) {
            // Не пишем сразу: заметка может продолжаться следующими
            // строками, и запись идёт одним UPDATE при её закрытии.
            note_ctx = Some((bid, leading, note.to_string()));
        } else if let Some((title, url)) = link {
            let c = sort_counters.entry(Some(parent_id)).or_insert(0);
            let si = *c; *c += 1;
            conn.execute(
                "INSERT INTO nodes (parent, kind, title, url, sort_idx, created) VALUES (?1, 'bookmark', ?2, ?3, ?4, datetime('now', 'localtime'))",
                params![parent_id, title, url, si],
            )?;
            res.links += 1;
            last_link = Some((conn.last_insert_rowid(), leading));
        } else {
            // Финального `else` тут не было, и строка, не похожая ни на папку,
            // ни на заметку, ни на «Название - URL», исчезала бесследно: возврат
            // был одним числом, и «файл разобран» не отличалось от «половина
            // пропала». Теперь пропуски считаются и показываются человеку.
            res.skipped += 1;
        }
    }
    // Заметка могла оказаться последней строкой файла — тогда закрывать её
    // нечему, и без этой строки она пропала бы целиком.
    flush_note(conn, &mut note_ctx)?;
    conn.execute_batch("COMMIT")?;
    Ok(res)
}

// ── Browser / URL-list importers ─────────────────────────────────────────────

fn to_rq<E: std::fmt::Display>(e: E) -> rusqlite::Error {
    rusqlite::Error::InvalidParameterName(e.to_string())
}

fn chromium_node(
    conn: &Connection,
    node: &serde_json::Value,
    parent: Option<i64>,
    sort: &mut i64,
    links: &mut usize,
    folders: &mut usize,
) -> Result<()> {
    match node["type"].as_str() {
        Some("folder") => {
            let untitled = t!("folder.untitled");
            let name = node["name"].as_str().unwrap_or(&untitled);
            conn.execute(
                "INSERT INTO nodes (parent, kind, title, sort_idx, created) VALUES (?1,'folder',?2,?3,
                     COALESCE(datetime(?4, 'unixepoch', 'localtime'), datetime('now', 'localtime')))",
                params![parent, name, *sort, chromium_date(&node["date_added"])],
            )?;
            *sort += 1; *folders += 1;
            let fid = conn.last_insert_rowid();
            if let Some(children) = node["children"].as_array() {
                let mut cs = 0i64;
                for child in children {
                    chromium_node(conn, child, Some(fid), &mut cs, links, folders)?;
                }
            }
        }
        Some("url") => {
            let name = node["name"].as_str().unwrap_or("");
            let url  = node["url"].as_str().unwrap_or("");
            if !url.is_empty() {
                conn.execute(
                    "INSERT INTO nodes (parent, kind, title, url, sort_idx, created) VALUES (?1,'bookmark',?2,?3,?4,
                         COALESCE(datetime(?5, 'unixepoch', 'localtime'), datetime('now', 'localtime')))",
                    params![parent, name, url, *sort, chromium_date(&node["date_added"])],
                )?;
                *sort += 1; *links += 1;
            }
        }
        _ => {}
    }
    Ok(())
}

pub fn import_chromium(conn: &Connection, json: &str, browser_name: &str) -> Result<(usize, usize)> {
    let v: serde_json::Value = serde_json::from_str(json).map_err(to_rq)?;
    conn.execute_batch("BEGIN")?;
    conn.execute(
        "INSERT INTO nodes (parent, kind, title, sort_idx, created) VALUES (NULL,'folder',?1,0, datetime('now', 'localtime'))",
        params![browser_name],
    )?;
    let root_id = conn.last_insert_rowid();
    let (mut links, mut folders, mut sort) = (0usize, 0usize, 0i64);

    if let Some(roots) = v["roots"].as_object() {
        for key in &["bookmark_bar", "other", "synced"] {
            if let Some(sect) = roots.get(*key) {
                if let Some(ch) = sect["children"].as_array() {
                    if ch.is_empty() { continue; }
                    let name = sect["name"].as_str().unwrap_or(key);
                    conn.execute(
                        "INSERT INTO nodes (parent, kind, title, sort_idx, created) VALUES (?1,'folder',?2,?3,
                             COALESCE(datetime(?4, 'unixepoch', 'localtime'), datetime('now', 'localtime')))",
                        params![root_id, name, sort, chromium_date(&sect["date_added"])],
                    )?;
                    sort += 1; folders += 1;
                    let sid = conn.last_insert_rowid();
                    let mut cs = 0i64;
                    for child in ch {
                        chromium_node(conn, child, Some(sid), &mut cs, &mut links, &mut folders)?;
                    }
                }
            }
        }
    }
    conn.execute_batch("COMMIT")?;
    Ok((links, folders))
}

pub fn import_firefox(conn: &Connection, places_path: &str, browser_name: &str) -> Result<(usize, usize)> {
    // Имя копии уникально на вызов: с постоянным `ua_ff_tmp.sqlite` два импорта
    // разом (так идут тесты) удаляли копию друг у друга — «файл занят».
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let base = format!("ua_ff_tmp_{}_{}.sqlite", std::process::id(),
                       SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    let tmp     = std::env::temp_dir().join(&base);
    let tmp_wal = std::env::temp_dir().join(format!("{base}-wal"));
    let tmp_shm = std::env::temp_dir().join(format!("{base}-shm"));

    std::fs::copy(places_path, &tmp).map_err(to_rq)?;
    for (ext, dst) in &[("-wal", &tmp_wal), ("-shm", &tmp_shm)] {
        let src = format!("{}{}", places_path, ext);
        if std::path::Path::new(&src).exists() { let _ = std::fs::copy(&src, dst); }
    }

    let ff = Connection::open_with_flags(&tmp, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(to_rq)?;

    let root_ff_id: i64 = ff.query_row(
        "SELECT id FROM moz_bookmarks WHERE parent IS NULL LIMIT 1", [], |r| r.get(0),
    ).unwrap_or(1);

    // Метки — папки внутри служебной «tags», в них те же ссылки второй раз.
    // Узнаём по признаку, а не по названию: так может называться и своя папка.
    let tags_ff_id: Option<i64> = ff.query_row(
        "SELECT id FROM moz_bookmarks WHERE guid = 'tags________'", [], |r| r.get(0),
    ).or_else(|_| ff.query_row(
        "SELECT folder_id FROM moz_bookmarks_roots WHERE root_name = 'tags'", [], |r| r.get(0),
    )).ok();

    struct FfNode { id: i64, parent: i64, bk_type: i64, title: Option<String>, fk: Option<i64>, pos: i64,
                    added: Option<i64> }

    let mut stmt = ff.prepare(
        "SELECT id, COALESCE(parent,0), type, title, fk, COALESCE(position,0), dateAdded FROM moz_bookmarks ORDER BY parent, position",
    ).map_err(to_rq)?;
    let ff_nodes: Vec<FfNode> = {
        let r: rusqlite::Result<Vec<FfNode>> = stmt.query_map([], |r| Ok(FfNode {
            id: r.get(0)?, parent: r.get(1)?, bk_type: r.get(2)?,
            title: r.get(3)?, fk: r.get(4)?, pos: r.get(5)?,
            // Не строго i64: мусор в колонке не должен ронять весь импорт —
            // такая дата просто не дата (firefox_date → время импорта)
            added: match r.get::<_, rusqlite::types::Value>(6)? {
                rusqlite::types::Value::Integer(us) => Some(us),
                _ => None,
            },
        }))?.collect();
        r?
    };

    let mut pstmt = ff.prepare("SELECT id, url FROM moz_places").map_err(to_rq)?;
    let places: std::collections::HashMap<i64, String> = {
        let r: rusqlite::Result<Vec<(i64, String)>> =
            pstmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect();
        r?.into_iter().collect()
    };
    drop(stmt); drop(pstmt); drop(ff);
    let _ = (std::fs::remove_file(&tmp), std::fs::remove_file(&tmp_wal), std::fs::remove_file(&tmp_shm));

    conn.execute_batch("BEGIN")?;
    conn.execute("INSERT INTO nodes (parent, kind, title, sort_idx, created) VALUES (NULL,'folder',?1,0, datetime('now', 'localtime'))", params![browser_name])?;
    let db_root = conn.last_insert_rowid();
    let (mut links, mut folders) = (0usize, 0usize);

    // Сверху вниз по дереву, а не по порядку id: папку, перенесённую внутрь
    // более новой, строки её содержимого опережали бы, и она терялась.
    let mut children: std::collections::HashMap<i64, Vec<&FfNode>> = std::collections::HashMap::new();
    for node in &ff_nodes {
        // Содержимое «tags» пропадает само: в очередь попадает только от родителя
        if node.id == root_ff_id || Some(node.id) == tags_ff_id { continue; }
        children.entry(node.parent).or_default().push(node);
    }
    let mut queue: std::collections::VecDeque<(&FfNode, i64)> = std::collections::VecDeque::new();
    queue.extend(children.remove(&root_ff_id).into_iter().flatten().map(|n| (n, db_root)));

    while let Some((node, parent_db)) = queue.pop_front() {
        match node.bk_type {
            2 => {
                let untitled = t!("folder.bookmarks");
                let title = node.title.as_deref().filter(|t| !t.is_empty()).unwrap_or(&untitled);
                conn.execute("INSERT INTO nodes (parent, kind, title, sort_idx, created) VALUES (?1,'folder',?2,?3,
                     COALESCE(datetime(?4, 'unixepoch', 'localtime'), datetime('now', 'localtime')))",
                    params![parent_db, title, node.pos, firefox_date(node.added)])?;
                let id = conn.last_insert_rowid();
                queue.extend(children.remove(&node.id).into_iter().flatten().map(|n| (n, id)));
                folders += 1;
            }
            1 => {
                if let Some(fk) = node.fk {
                    if let Some(url) = places.get(&fk) {
                        if !url.starts_with("place:") {
                            let title = node.title.as_deref().filter(|t| !t.is_empty()).unwrap_or(url.as_str());
                            conn.execute("INSERT INTO nodes (parent, kind, title, url, sort_idx, created) VALUES (?1,'bookmark',?2,?3,?4,
                                 COALESCE(datetime(?5, 'unixepoch', 'localtime'), datetime('now', 'localtime')))",
                                params![parent_db, title, url, node.pos, firefox_date(node.added)])?;
                            links += 1;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    conn.execute_batch("COMMIT")?;
    Ok((links, folders))
}

/// Простой список ссылок: одна строка — один адрес.
///
/// `folder_name = None` — класть прямо в `dest_parent` (так делаем, когда
/// целевая папка пуста: заворачивать содержимое в подпапку там незачем).
/// `Some(имя)` — создать папку и класть в неё; имя подбирает вызывающий через
/// `unique_folder_title`.
///
/// Пустые строки и `#`-комментарии в `skipped` не попадают: это не «не
/// разобрано», а сознательный пропуск, и раздувать ими цифру значило бы пугать
/// человека на ровном месте.
pub fn import_txt_urls(
    conn: &Connection,
    text: &str,
    folder_name: Option<&str>,
    dest_parent: Option<i64>,
) -> Result<TxtImportResult> {
    conn.execute_batch("BEGIN")?;
    let mut res = TxtImportResult::default();
    // Куда класть ссылки и с какого номера. Жёсткий `sort_idx = 0` у папки был
    // вклиниванием: она вставала перед содержимым непустой целевой папки.
    let (parent, mut si) = match folder_name {
        Some(name) => {
            conn.execute(
                "INSERT INTO nodes (parent, kind, title, sort_idx, created) VALUES (?1,'folder',?2,?3, datetime('now', 'localtime'))",
                params![dest_parent, name, next_sort_idx(conn, dest_parent)],
            )?;
            res.folders += 1;
            res.folder = Some(name.to_string());
            (Some(conn.last_insert_rowid()), 0)
        }
        None => (dest_parent, next_sort_idx(conn, dest_parent)),
    };
    for line in text.lines() {
        let url = line.trim();
        if url.is_empty() || url.starts_with('#') { continue; }
        conn.execute("INSERT INTO nodes (parent, kind, title, url, sort_idx, created) VALUES (?1,'bookmark',?2,?3,?4, datetime('now', 'localtime'))",
            params![parent, url, url, si])?;
        si += 1;
        res.links += 1;
    }
    conn.execute_batch("COMMIT")?;
    Ok(res)
}

// ── Import from another DB ────────────────────────────────────────────────────

#[derive(serde::Serialize)]
pub struct ImportAnalysis {
    pub source_path:     String,
    pub total_bookmarks: usize,
    pub new_count:       usize,
    pub duplicate_count: usize,
    pub total_folders:   usize,
}

pub struct SrcNode {
    pub id:     i64,
    pub parent: Option<i64>,
    pub kind:   String,
    pub title:  String,
    pub url:    Option<String>,
    pub note:   Option<String>,
    /// Имя файла значка (`домен.расширение`). В отличие от снимка `{id}.png`,
    /// имя favicon осмысленно в любой базе — оно построено из домена, — поэтому
    /// колонку можно переносить как есть, без файловых операций.
    pub favicon: Option<String>,
    /// Дата создания в источнике. Источник открыт только на чтение и мог не
    /// пройти миграцию — дата ua.dat переводится при переносе.
    pub created: Option<String>,
}

fn normalize_url_for_dedup(url: &str) -> String {
    let lower = url.trim().to_lowercase();
    let without_scheme = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .unwrap_or(&lower);
    let without_www = without_scheme.strip_prefix("www.").unwrap_or(without_scheme);
    without_www.trim_end_matches('/').to_string()
}

pub fn collect_urls(conn: &Connection) -> Result<std::collections::HashSet<String>> {
    let mut stmt = conn.prepare(
        "SELECT url FROM nodes WHERE kind='bookmark' AND url IS NOT NULL AND url != ''"
    )?;
    let result: Result<std::collections::HashSet<String>> = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .map(|r| r.map(|u| normalize_url_for_dedup(&u)))
        .collect();
    result
}

/// Узлы источника В ПОРЯДКЕ ПОЛЬЗОВАТЕЛЯ: `ORDER BY sort_idx, id`, как в
/// `get_subtree`. Раньше стояло `ORDER BY id` — порядок создания, — и ручная
/// сортировка источника при импорте терялась целиком.
///
/// Без корзины: берётся то, до чего можно дойти от корня по живым узлам. Одной
/// отметки `deleted` мало — внутри удалённой папки бывают неотмеченные ссылки.
/// Источник открыт только на чтение; в базе старой версии колонки может не быть.
pub fn read_src_nodes(src: &Connection) -> Result<Vec<SrcNode>> {
    let has_trash = src.prepare("SELECT deleted FROM nodes LIMIT 0").is_ok();
    let live = if has_trash { "COALESCE(n.deleted, 0) = 0" } else { "1" };
    let mut stmt = src.prepare(&format!(
        "WITH RECURSIVE live(id) AS (
             SELECT n.id FROM nodes n WHERE n.parent IS NULL AND {live}
             UNION
             SELECT n.id FROM nodes n JOIN live l ON n.parent = l.id WHERE {live}
         )
         SELECT id, parent, kind, title, url, note, favicon, created
         FROM nodes WHERE id IN (SELECT id FROM live) ORDER BY sort_idx, id"
    ))?;
    let result: Result<Vec<SrcNode>> = stmt.query_map([], |r| Ok(SrcNode {
        id:     r.get(0)?,
        parent: r.get(1)?,
        kind:   r.get(2)?,
        title:  r.get(3)?,
        url:    r.get(4)?,
        note:   r.get(5)?,
        // Колонка дописана В КОНЕЦ списка намеренно: индексы 0–5 остаются за
        // прежними полями и не сдвигаются.
        favicon: r.get(6)?,
        created: r.get::<_, Option<String>>(7)?
            .map(|c| ua_date_to_iso(&c).unwrap_or(c)),
    }))?.collect();
    result
}

pub fn analyze_import_db(
    nodes: &[SrcNode],
    current_urls: &std::collections::HashSet<String>,
    source_path: String,
) -> ImportAnalysis {
    let total_folders = nodes.iter().filter(|n| n.kind == "folder").count();
    let mut total_bookmarks = 0usize;
    let mut new_count = 0usize;
    let mut duplicate_count = 0usize;

    for n in nodes.iter().filter(|n| n.kind == "bookmark") {
        let Some(url) = &n.url else { continue };
        if url.is_empty() { continue }
        total_bookmarks += 1;
        if current_urls.contains(&normalize_url_for_dedup(url)) {
            duplicate_count += 1;
        } else {
            new_count += 1;
        }
    }

    ImportAnalysis { source_path, total_bookmarks, new_count, duplicate_count, total_folders }
}

/// Следующий свободный `sort_idx` в папке назначения: `MAX + 1`, у пустой — 0.
/// Нужен, чтобы импортированное вставало В КОНЕЦ, а не вклинивалось между
/// существующими записями. `WHERE parent IS ?1`, а не `=`: у корневых узлов
/// parent = NULL, а `= NULL` в SQLite всегда ложь.
fn next_sort_idx(dest: &Connection, parent: Option<i64>) -> i64 {
    dest.query_row(
        "SELECT COALESCE(MAX(sort_idx), -1) + 1 FROM nodes WHERE parent IS ?1",
        params![parent],
        |r| r.get(0),
    ).unwrap_or(0)
}

/// Ссылки источника, которых ещё нет в открытой базе.
fn new_bookmarks<'a>(
    nodes: &'a [SrcNode],
    current_urls: &'a std::collections::HashSet<String>,
) -> impl Iterator<Item = &'a SrcNode> {
    nodes.iter()
        .filter(|n| n.kind == "bookmark")
        .filter(|n| n.url.as_deref()
            .is_some_and(|u| !u.is_empty() && !current_urls.contains(&normalize_url_for_dedup(u))))
}

/// Имена файлов значков, которые нужны импортируемым ссылкам.
pub fn new_favicons(nodes: &[SrcNode], current_urls: &std::collections::HashSet<String>) -> Vec<String> {
    let mut names: Vec<String> = new_bookmarks(nodes, current_urls).filter_map(|n| n.favicon.clone()).collect();
    names.sort();
    names.dedup();
    names
}

pub fn execute_import_from_nodes(
    dest: &Connection,
    nodes: &[SrcNode],
    dest_parent: Option<i64>,
    current_urls: &std::collections::HashSet<String>,
) -> Result<usize> {
    let new_bm_ids: std::collections::HashSet<i64> = new_bookmarks(nodes, current_urls).map(|n| n.id).collect();

    if new_bm_ids.is_empty() { return Ok(0); }

    let node_map: std::collections::HashMap<i64, &SrcNode> =
        nodes.iter().map(|n| (n.id, n)).collect();

    // Collect ancestor folder IDs needed by new bookmarks
    let mut needed_folders: std::collections::HashSet<i64> = std::collections::HashSet::new();
    for &bm_id in &new_bm_ids {
        let mut cur = node_map.get(&bm_id).and_then(|n| n.parent);
        while let Some(pid) = cur {
            if !needed_folders.insert(pid) { break; }
            cur = node_map.get(&pid).and_then(|n| n.parent);
        }
    }

    // Build parent→children map for BFS (None key = attach to dest_parent)
    //
    // Обходим `nodes`, а НЕ `needed_folders`: последнее — HashSet, порядок его
    // итерации не определён и меняется от запуска к запуску, поэтому папки
    // приезжали в случайном порядке — даже не в порядке создания. `nodes`
    // упорядочен по sort_idx источника, значит и папки встанут как у человека.
    let mut children_of: std::collections::HashMap<Option<i64>, Vec<i64>> =
        std::collections::HashMap::new();
    for node in nodes.iter().filter(|n| needed_folders.contains(&n.id)) {
        let key = node.parent.filter(|p| needed_folders.contains(p));
        children_of.entry(key).or_default().push(node.id);
    }

    // Нет своей даты у источника — время импорта, одно на всех. Явно, а не
    // триггером: его UPDATE на каждую вставку удваивал время импорта
    // (91 тыс. ссылок: 1,9 → 4,1 с).
    let now: String = dest.query_row("SELECT datetime('now', 'localtime')", [], |r| r.get(0))?;
    let created_of = |n: &SrcNode| n.created.clone().unwrap_or_else(|| now.clone());

    dest.execute_batch("BEGIN")?;
    let mut id_map: std::collections::HashMap<i64, i64> = std::collections::HashMap::new();
    // Нумерация своя для каждого родителя и продолжает существующую: общий
    // счётчик с нуля означал, что импортированное вклинивается между старыми
    // записями — JS сортирует по sort_idx, а при равенстве по id (app.js:1577).
    let mut next_idx: std::collections::HashMap<Option<i64>, i64> =
        std::collections::HashMap::new();
    let mut take_idx = |parent: Option<i64>| -> i64 {
        let slot = next_idx.entry(parent).or_insert_with(|| next_sort_idx(dest, parent));
        let v = *slot;
        *slot += 1;
        v
    };

    // BFS: insert folders top-down
    let mut queue: std::collections::VecDeque<i64> =
        children_of.get(&None).cloned().unwrap_or_default().into();
    while let Some(fid) = queue.pop_front() {
        if let Some(node) = node_map.get(&fid) {
            let new_parent = node.parent
                .and_then(|p| id_map.get(&p).copied())
                .or(dest_parent);
            let si = take_idx(new_parent);
            dest.execute(
                "INSERT INTO nodes (parent, kind, title, sort_idx, created) VALUES (?1,?2,?3,?4,?5)",
                params![new_parent, &node.kind, &node.title, si, created_of(node)],
            )?;
            id_map.insert(fid, dest.last_insert_rowid());
            if let Some(children) = children_of.get(&Some(fid)) {
                queue.extend(children);
            }
        }
    }

    // Insert new bookmarks
    let mut count = 0usize;
    for node in nodes.iter().filter(|n| new_bm_ids.contains(&n.id)) {
        let new_parent = node.parent
            .and_then(|p| id_map.get(&p).copied())
            .or(dest_parent);
        let si = take_idx(new_parent);
        dest.execute(
            "INSERT INTO nodes (parent, kind, title, url, note, sort_idx, favicon, created) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            params![new_parent, &node.kind, &node.title, &node.url, &node.note, si, &node.favicon, created_of(node)],
        )?;
        count += 1;
    }

    dest.execute_batch("COMMIT")?;
    Ok(count)
}

// ── Тесты слоя БД ────────────────────────────────────────────────────────────
//
// Проверяют порядок при импорте из другой базы. Тест писался ПОД ТРИ КОНКРЕТНЫХ
// ДЕФЕКТА и на коде до правки падает по каждому из них:
//   1. `read_src_nodes` читал `ORDER BY id` — терялся ручной порядок источника;
//   2. `children_of` строился обходом HashSet — папки приезжали в случайном
//      порядке, разном от запуска к запуску;
//   3. счётчик `sort_idx` начинался с нуля — импортированное вклинивалось между
//      существующими записями приёмника, а не вставало в конец.
#[cfg(test)]
mod tests {
    use super::*;

    fn folder(c: &Connection, parent: Option<i64>, title: &str, si: i64) -> i64 {
        c.execute(
            "INSERT INTO nodes (parent, kind, title, sort_idx) VALUES (?1,'folder',?2,?3)",
            params![parent, title, si],
        ).unwrap();
        c.last_insert_rowid()
    }

    fn link(c: &Connection, parent: Option<i64>, title: &str, url: &str, si: i64) -> i64 {
        c.execute(
            "INSERT INTO nodes (parent, kind, title, url, sort_idx) VALUES (?1,'bookmark',?2,?3,?4)",
            params![parent, title, url, si],
        ).unwrap();
        c.last_insert_rowid()
    }

    /// Снимок берёт браузер корневой папки, как и открытие ссылки: на любой
    /// глубине — opener самой верхней папки, а не ближайшей; пусто — как не задано.
    #[test]
    fn root_opener_walks_to_top_folder() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let top  = folder(&c, None, "Прокси", 0);
        let mid  = folder(&c, Some(top), "Вложенная", 0);
        let deep = link(&c, Some(mid), "Глубоко", "https://deep.example", 0);
        let near = link(&c, Some(top), "Рядом", "https://near.example", 1);
        let bare = folder(&c, None, "Без браузера", 1);
        let l_bare = link(&c, Some(bare), "Обычная", "https://plain.example", 0);
        let in_root = link(&c, None, "В корне", "https://root.example", 2);
        let empty = folder(&c, None, "Пустой opener", 2);
        let l_empty = link(&c, Some(empty), "Л", "https://e.example", 0);

        let tor = r"D:\Tor Browser\Browser\firefox.exe";
        c.execute("UPDATE nodes SET opener = ?1 WHERE id = ?2", params![tor, top]).unwrap();
        // У вложенной папки свой opener — его брать НЕЛЬЗЯ, решает корневая.
        c.execute("UPDATE nodes SET opener = 'C:\\x\\chrome.exe' WHERE id = ?1", params![mid]).unwrap();
        c.execute("UPDATE nodes SET opener = '' WHERE id = ?1", params![empty]).unwrap();

        assert_eq!(root_opener(&c, deep).unwrap().as_deref(), Some(tor), "глубокая ссылка");
        assert_eq!(root_opener(&c, near).unwrap().as_deref(), Some(tor), "ссылка прямо в корневой папке");
        assert_eq!(root_opener(&c, l_bare).unwrap(), None, "корневая папка без opener");
        assert_eq!(root_opener(&c, in_root).unwrap(), None, "ссылка в корне");
        assert_eq!(root_opener(&c, l_empty).unwrap(), None, "пустая строка = не задано");
        assert_eq!(root_opener(&c, 9999).unwrap(), None, "нет такого узла");

        // В корзине: parent = NULL, папки над ней нет — как ссылка в корне.
        c.execute("UPDATE nodes SET deleted = 1, deleted_parent = parent, parent = NULL WHERE id = ?1",
            params![deep]).unwrap();
        assert_eq!(root_opener(&c, deep).unwrap(), None, "ссылка в корзине");
    }

    /// get_nodes — источник точечных обновлений в JS: узел обязан прийти ровно
    /// таким, каким его отдаёт get_tree, включая count без удалённых ссылок,
    /// а удалённый узел не должен прийти вовсе.
    #[test]
    fn get_nodes_matches_get_tree() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let a  = folder(&c, None, "A", 0);
        let b  = folder(&c, Some(a), "B", 2);
        let l1 = link(&c, Some(a), "L1", "https://one.example", 0);
        let l2 = link(&c, Some(a), "L2", "https://two.example", 1);
        c.execute("UPDATE nodes SET note = 'заметка', favicon = 'one.example.png', thumb = 'shot.png' WHERE id = ?1",
            params![l1]).unwrap();
        c.execute("UPDATE nodes SET deleted = 1, deleted_parent = parent, parent = NULL WHERE id = ?1",
            params![l2]).unwrap();

        let got = get_nodes(&c, &[b, l2, a, l1, 9999]).unwrap();
        let got_ids: Vec<i64> = got.iter().map(|n| n.id).collect();
        assert_eq!(got_ids, vec![b, a, l1], "удалённый и несуществующий не приходят, порядок как в запросе");

        let tree: std::collections::HashMap<i64, serde_json::Value> = get_tree(&c).unwrap().iter()
            .map(|n| (n.id, serde_json::to_value(n).unwrap())).collect();
        for n in &got {
            assert_eq!(serde_json::to_value(n).unwrap(), tree[&n.id], "узел {} расходится с get_tree", n.id);
        }
        assert_eq!(got[1].count, 1, "count папки A без удалённой ссылки");
    }

    /// `count` — только ссылки непосредственно в папке: в дереве живые (включая
    /// старые строки с deleted = NULL), в корзине удалённые. Строки «удалённая,
    /// но parent на живую папку» и «живая, но parent на удалённую» штатным путём
    /// не возникают — они здесь, чтобы проверить условие на deleted с обеих сторон.
    #[test]
    fn tree_count_live_and_trash() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let set_deleted = |id: i64, detach: bool| {
            let sql = if detach { "UPDATE nodes SET deleted = 1, deleted_parent = parent, parent = NULL WHERE id = ?1" }
                      else      { "UPDATE nodes SET deleted = 1 WHERE id = ?1" };
            c.execute(sql, params![id]).unwrap();
        };
        let a  = folder(&c, None, "A", 0);
        let s  = folder(&c, Some(a), "S", 0);
        link(&c, Some(a), "a1", "https://a1.example", 1);
        link(&c, Some(a), "a2", "https://a2.example", 2);
        let a3 = link(&c, Some(a), "a3", "https://a3.example", 3);
        let a4 = link(&c, Some(a), "a4", "https://a4.example", 4);
        let a5 = link(&c, Some(a), "a5", "https://a5.example", 5);
        link(&c, Some(s), "s1", "https://s1.example", 1);
        // Папка D с содержимым удалена так, как это делает delete_folder
        let d  = folder(&c, Some(a), "D", 6);
        let dd = folder(&c, Some(d), "DD", 0);
        let d1 = link(&c, Some(d), "d1", "https://d1.example", 1);
        let d2 = link(&c, Some(d), "d2", "https://d2.example", 2);
        let d3 = link(&c, Some(d), "d3", "https://d3.example", 3);
        let dd1 = link(&c, Some(dd), "dd1", "https://dd1.example", 1);

        set_deleted(a3, true);                                    // ссылка удалена сама по себе
        c.execute("UPDATE nodes SET deleted = NULL WHERE id = ?1", params![a4]).unwrap(); // старая строка
        set_deleted(a5, false);                                   // удалена, parent остался A
        for id in [dd, d1, d2, dd1] { set_deleted(id, false); }   // потомки D (d3 оставлен живым)
        set_deleted(d, true);

        let counts = |nodes: Vec<TreeNode>| -> std::collections::HashMap<i64, i64> {
            nodes.into_iter().map(|n| (n.id, n.count)).collect()
        };
        let tree = counts(get_tree(&c).unwrap());
        assert_eq!(tree[&a], 3, "A: a1, a2 и a4 (deleted = NULL); без a3, a5, папок S и D");
        assert_eq!(tree[&s], 1, "S: s1");
        let nodes = counts(get_nodes(&c, &[a, s]).unwrap());
        assert_eq!((nodes[&a], nodes[&s]), (3, 1), "get_nodes считает так же, как get_tree");

        let trash = counts(get_trash(&c).unwrap());
        assert_eq!(trash[&d], 2, "D в корзине: d1 и d2, без живой d3 и папки DD");
        assert_eq!(trash[&dd], 1, "DD в корзине: dd1");
        assert_eq!(trash[&a3], 0, "у ссылки count = 0");
        let _ = d3;
    }

    /// Правка заметки на месте: многострочный текст с отступами обязан
    /// вернуться из get_tree байт в байт — отступы, табуляция, пустая строка,
    /// пробелы в конце строк, перевод строки в конце. Пустая — NULL.
    #[test]
    fn note_saved_verbatim() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let a = folder(&c, None, "A", 0);
        let l = link(&c, Some(a), "L", "https://l.example", 0);
        let note_of_l = |c: &Connection| get_tree(c).unwrap().into_iter()
            .find(|n| n.id == l).unwrap().note;

        let text = "  Список:\n    - первый  \n\t- второй\n\n        глубже\n";
        assert_eq!(update_note(&c, l, text).unwrap(), 1);
        assert_eq!(note_of_l(&c).as_deref(), Some(text), "заметка изменилась при сохранении");

        assert_eq!(update_note(&c, l, "  \n\t ").unwrap(), 1);
        assert_eq!(note_of_l(&c), None, "строка из пробелов — это отсутствие заметки");

        assert_eq!(update_note(&c, 9999, "текст").unwrap(), 0, "несуществующая ссылка — 0 строк");
    }

    /// Дата ua.dat (`ДДММГГччммсс`, как её читал прежний parseUADate) —
    /// в «ГГГГ-ММ-ДД чч:мм:сс»; миграция в init переводит только такие строки,
    /// остальное не трогает и повторно ничего не меняет.
    #[test]
    fn ua_created_migrates_to_iso() {
        assert_eq!(ua_date_to_iso("150308142530").as_deref(), Some("2008-03-15 14:25:30"));
        assert_eq!(ua_date_to_iso("010100000000").as_deref(), Some("2000-01-01 00:00:00"));
        assert_eq!(ua_date_to_iso("311299235959").as_deref(), Some("2099-12-31 23:59:59"));
        for bad in ["321308000000", "001308000000", "151308000000", "150308246000", "15030814253", "15030814253x", ""] {
            assert_eq!(ua_date_to_iso(bad), None, "«{bad}» не дата ua.dat");
        }

        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let rows = [("старая", Some("150308142530")), ("невозможная", Some("321308000000")),
                    ("уже новая", Some("2026-09-29 12:00:00")), ("посторонняя", Some("вчера")),
                    ("без даты", None)];
        for (t, d) in rows {
            c.execute("INSERT INTO nodes (kind, title, created) VALUES ('bookmark', ?1, ?2)", params![t, d]).unwrap();
        }
        let created = |c: &Connection, t: &str| c.query_row(
            "SELECT created FROM nodes WHERE title = ?1", [t], |r| r.get::<_, Option<String>>(0)).unwrap();
        for _ in 0..2 {  // второй init — повторная миграция ничего не меняет
            init(&c).unwrap();
            assert_eq!(created(&c, "старая").as_deref(), Some("2008-03-15 14:25:30"));
            assert_eq!(created(&c, "невозможная").as_deref(), Some("321308000000"));
            assert_eq!(created(&c, "уже новая").as_deref(), Some("2026-09-29 12:00:00"));
            assert_eq!(created(&c, "посторонняя").as_deref(), Some("вчера"));
            assert_eq!(created(&c, "без даты"), None, "старым ссылкам дату не придумываем");
        }
    }

    /// Каждый путь добавления пишет дату создания: триггера нет (он удваивал
    /// время импорта), поэтому пропущенный INSERT ловится только здесь.
    /// Импорт со своей датой источника обязан её сохранить.
    #[test]
    fn every_insert_path_sets_created() {
        const ISO: &str = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]";
        let check = |name: &str, run: &dyn Fn(&Connection)| {
            let c = Connection::open_in_memory().unwrap();
            init(&c).unwrap();
            run(&c);
            let (total, bad): (i64, i64) = c.query_row(
                &format!("SELECT COUNT(*), COALESCE(SUM(created IS NULL OR created NOT GLOB '{ISO}'), 0) FROM nodes"),
                [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
            assert!(total > 0, "{name}: ничего не вставлено — проверка пустая");
            assert_eq!(bad, 0, "{name}: {bad} из {total} узлов без даты создания");
        };

        check("insert_folder / insert_bookmark", &|c| {
            let f = insert_folder(c, None, "Папка").unwrap();
            insert_folder(c, Some(f), "Подпапка").unwrap();
            insert_bookmark(c, Some(f), "Ссылка", "https://a.example/", Some("заметка")).unwrap();
        });
        check("ua.dat", &|c| {
            let nodes = crate::importer::parse(
                "Корень!!!\t#\n\tПапка\t#\t\t\t150308142530\n\t\tСсылка\thttps://a.example/\t\t\t\t\n");
            import(c, &nodes, None).unwrap();
            let d: String = c.query_row("SELECT created FROM nodes WHERE title='Папка'", [], |r| r.get(0)).unwrap();
            assert_eq!(d, "2008-03-15 14:25:30", "ua.dat: своя дата источника");
        });
        check("HTML", &|c| {
            import_html(c, "<DL><p>\n<DT><H3>Папка</H3>\n<DL><p>\n<DT><A HREF=\"https://a.example/\">A</A>\n</DL><p>\n</DL><p>\n", None).unwrap();
        });
        check("TXT", &|c| {
            import_txt(c, "[Корень]\n  [Папка]\n    A - https://a.example/\n      Заметка: текст\n", None).unwrap();
        });
        check("TXT-список в папку", &|c| {
            import_txt_urls(c, "https://a.example/\nhttps://b.example/\n", Some("Список"), None).unwrap();
        });
        check("TXT-список без папки", &|c| {
            let f = insert_folder(c, None, "Куда").unwrap();
            import_txt_urls(c, "https://a.example/\n", None, Some(f)).unwrap();
        });
        check("Chromium", &|c| {
            import_chromium(c, r#"{"roots":{"bookmark_bar":{"name":"Панель","children":[
                {"type":"folder","name":"Папка","children":[{"type":"url","name":"A","url":"https://a.example/"}]},
                {"type":"url","name":"B","url":"https://b.example/"}]}}}"#, "Chrome").unwrap();
        });
        check("Firefox", &|c| {
            let p = std::env::temp_dir().join(format!("ua_test_places_{}.sqlite", std::process::id()));
            let _ = std::fs::remove_file(&p);
            {
                let ff = Connection::open(&p).unwrap();
                ff.execute_batch(
                    "CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT);
                     CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, parent INTEGER, type INTEGER,
                                                 title TEXT, fk INTEGER, position INTEGER, dateAdded INTEGER);
                     INSERT INTO moz_places VALUES (10, 'https://a.example/');
                     INSERT INTO moz_bookmarks VALUES (1, NULL, 2, 'root', NULL, 0, NULL);
                     INSERT INTO moz_bookmarks VALUES (2, 1, 2, 'Меню', NULL, 0, NULL);
                     INSERT INTO moz_bookmarks VALUES (3, 2, 1, 'A', 10, 0, NULL);").unwrap();
            }
            let (links, _) = import_firefox(c, p.to_str().unwrap(), "Firefox").unwrap();
            let _ = std::fs::remove_file(&p);
            assert_eq!(links, 1, "Firefox: тестовый places.sqlite разобран");
        });
        check("другая база", &|c| {
            let src = Connection::open_in_memory().unwrap();
            init(&src).unwrap();
            let f = folder(&src, None, "Папка", 0);
            let old = link(&src, Some(f), "Старая", "https://old.example/", 0);
            link(&src, Some(f), "Без даты", "https://nodate.example/", 1);
            // Источник открыт только на чтение и мог не пройти миграцию
            src.execute("UPDATE nodes SET created = '150308142530' WHERE id = ?1", params![old]).unwrap();
            let nodes = read_src_nodes(&src).unwrap();
            execute_import_from_nodes(c, &nodes, None, &Default::default()).unwrap();
            let d: String = c.query_row("SELECT created FROM nodes WHERE title='Старая'", [], |r| r.get(0)).unwrap();
            assert_eq!(d, "2008-03-15 14:25:30", "другая база: своя дата источника");
        });
    }

    // ── Даты источника при импорте ──────────────────────────────────────────
    // Известная дата: 1695484800 = 2023-09-23 16:00:00 UTC. В Chromium это
    // 13339958400000000 (мкс от 1601), в Firefox — 1695484800000000 (мкс Unix).
    // Ожидание считает сам SQLite (`localtime`) — тест не зависит от пояса.
    const KNOWN: i64 = 1_695_484_800;

    fn local_of(c: &Connection, secs: i64) -> String {
        c.query_row("SELECT datetime(?1, 'unixepoch', 'localtime')", [secs], |r| r.get(0)).unwrap()
    }
    fn now_local(c: &Connection) -> String {
        c.query_row("SELECT datetime('now', 'localtime')", [], |r| r.get(0)).unwrap()
    }
    fn created_by_title(c: &Connection, t: &str) -> String {
        c.query_row("SELECT created FROM nodes WHERE title = ?1", [t], |r| r.get(0))
            .unwrap_or_else(|e| panic!("«{t}»: {e}"))
    }
    /// Не дата — время импорта: между «до» и «после» (строки ISO сравнимы).
    fn assert_import_time(c: &Connection, t: &str, before: &str, after: &str) {
        let d = created_by_title(c, t);
        assert!(d.as_str() >= before && d.as_str() <= after,
                "«{t}»: ожидалось время импорта ({before} … {after}), а стоит {d}");
    }

    #[test]
    fn html_import_reads_add_date() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let html = format!(concat!(
            "<DL><p>\n",
            "<DT><H3 ADD_DATE=\"{k}\" LAST_MODIFIED=\"1\">Папка</H3>\n",
            "<DL><p>\n",
            "<DT><A HREF=\"https://a.example/\" ADD_DATE=\"{k}\" ICON=\"data:x\">Известная</A>\n",
            "<DT><a href=\"https://b.example/\" add_date=\"{k}\">Строчные</a>\n",
            "<DT><A HREF=\"https://c.example/\">Без атрибута</A>\n",
            "<DT><A HREF=\"https://d.example/\" ADD_DATE=\"0\">Ноль</A>\n",
            "<DT><A HREF=\"https://e.example/\" ADD_DATE=\"abc\">Мусор</A>\n",
            "<DT><A HREF=\"https://f.example/\" ADD_DATE=\"-5\">Минус</A>\n",
            "<DT><A HREF=\"https://g.example/\" ADD_DATE=\"{k}000\">Миллисекунды</A>\n",
            "<DT><A HREF=\"https://h.example/\" ADD_DATE=\"\">Пусто</A>\n",
            "<DT><A HREF=\"https://i.example/\">ADD_DATE=\"{k}\" в названии</A>\n",
            "</DL><p>\n</DL><p>\n"), k = KNOWN);
        let before = now_local(&c);
        import_html(&c, &html, None).unwrap();
        let after = now_local(&c);

        let want = local_of(&c, KNOWN);
        for t in ["Папка", "Известная", "Строчные"] {
            assert_eq!(created_by_title(&c, t), want, "«{t}»: дата из ADD_DATE");
        }
        for t in ["Без атрибута", "Ноль", "Мусор", "Минус", "Миллисекунды", "Пусто",
                  "ADD_DATE=\"1695484800\" в названии"] {
            assert_import_time(&c, t, &before, &after);
        }
    }

    #[test]
    fn chromium_import_reads_date_added() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let json = r#"{"roots":{"bookmark_bar":{"name":"Панель","date_added":"13339958400000000","children":[
            {"type":"folder","name":"Папка","date_added":"13339958400000000","children":[
                {"type":"url","name":"Строкой","url":"https://a.example/","date_added":"13339958400000000"},
                {"type":"url","name":"Числом","url":"https://b.example/","date_added":13339958400000000},
                {"type":"url","name":"Без поля","url":"https://c.example/"},
                {"type":"url","name":"Ноль","url":"https://d.example/","date_added":"0"},
                {"type":"url","name":"Мусор","url":"https://e.example/","date_added":"abc"},
                {"type":"url","name":"Минус","url":"https://f.example/","date_added":"-5"},
                {"type":"url","name":"Секунды Unix","url":"https://g.example/","date_added":"1695484800"},
                {"type":"url","name":"Не то","url":"https://h.example/","date_added":true}
            ]}]}}}"#;
        let before = now_local(&c);
        import_chromium(&c, json, "Edge").unwrap();
        let after = now_local(&c);

        let want = local_of(&c, KNOWN);
        for t in ["Панель", "Папка", "Строкой", "Числом"] {
            assert_eq!(created_by_title(&c, t), want, "«{t}»: дата из date_added");
        }
        for t in ["Без поля", "Ноль", "Мусор", "Минус", "Секунды Unix", "Не то"] {
            assert_import_time(&c, t, &before, &after);
        }
    }

    #[test]
    fn firefox_import_reads_date_added() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let p = std::env::temp_dir().join(format!("ua_test_ffdates_{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&p);
        {
            let ff = Connection::open(&p).unwrap();
            ff.execute_batch(&format!(
                "CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT);
                 CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, parent INTEGER, type INTEGER,
                                             title TEXT, fk INTEGER, position INTEGER, dateAdded INTEGER);
                 INSERT INTO moz_places VALUES (10,'https://a.example/'),(11,'https://b.example/'),
                     (12,'https://c.example/'),(13,'https://d.example/'),(14,'https://e.example/'),
                     (15,'https://f.example/');
                 INSERT INTO moz_bookmarks VALUES (1, NULL, 2, 'root', NULL, 0, NULL);
                 INSERT INTO moz_bookmarks VALUES (2, 1, 2, 'Папка', NULL, 0, {us});
                 INSERT INTO moz_bookmarks VALUES (3, 2, 1, 'Известная', 10, 0, {us});
                 INSERT INTO moz_bookmarks VALUES (4, 2, 1, 'Без даты', 11, 1, NULL);
                 INSERT INTO moz_bookmarks VALUES (5, 2, 1, 'Ноль', 12, 2, 0);
                 INSERT INTO moz_bookmarks VALUES (6, 2, 1, 'Минус', 13, 3, -5);
                 INSERT INTO moz_bookmarks VALUES (7, 2, 1, 'Секунды', 14, 4, {k});
                 INSERT INTO moz_bookmarks VALUES (8, 2, 1, 'Мусор', 15, 5, 'abc');",
                us = KNOWN * 1_000_000, k = KNOWN)).unwrap();
        }
        let before = now_local(&c);
        let res = import_firefox(&c, p.to_str().unwrap(), "Firefox");
        let after = now_local(&c);
        let _ = std::fs::remove_file(&p);
        assert_eq!(res.unwrap().0, 6, "все ссылки разобраны, мусор импорт не уронил");

        let want = local_of(&c, KNOWN);
        for t in ["Папка", "Известная"] {
            assert_eq!(created_by_title(&c, t), want, "«{t}»: дата из dateAdded");
        }
        for t in ["Без даты", "Ноль", "Минус", "Секунды", "Мусор"] {
            assert_import_time(&c, t, &before, &after);
        }
    }

    /// Круг «экспорт HTML → импорт»: дата возвращается та же. У узлов без
    /// даты (и с датой не в нашем формате) ADD_DATE нет совсем.
    #[test]
    fn html_export_import_keeps_created() {
        let src = Connection::open_in_memory().unwrap();
        init(&src).unwrap();
        let root = folder(&src, None, "Корень", 0);
        let f  = folder(&src, Some(root), "Папка", 0);
        let a  = link(&src, Some(f), "С датой", "https://a.example/", 0);
        link(&src, Some(f), "Без даты", "https://b.example/", 1);
        let odd = link(&src, Some(f), "Чужой формат", "https://c.example/", 2);
        src.execute("UPDATE nodes SET created = '2023-09-23 19:00:00' WHERE id = ?1", [f]).unwrap();
        src.execute("UPDATE nodes SET created = '2021-02-03 04:05:06' WHERE id = ?1", [a]).unwrap();
        src.execute("UPDATE nodes SET created = 'вчера' WHERE id = ?1", [odd]).unwrap();

        let html = export_html(&src, root).unwrap();
        for line in html.lines().filter(|l| l.contains("Без даты") || l.contains("Чужой формат")) {
            assert!(!line.to_ascii_lowercase().contains("add_date"), "лишний ADD_DATE: {line}");
        }
        assert_eq!(html.matches("ADD_DATE=\"").count(), 2, "ADD_DATE только у папки и ссылки с датой:\n{html}");

        let dest = Connection::open_in_memory().unwrap();
        init(&dest).unwrap();
        let before = now_local(&dest);
        import_html(&dest, &html, None).unwrap();
        let after = now_local(&dest);
        assert_eq!(created_by_title(&dest, "Папка"), "2023-09-23 19:00:00");
        assert_eq!(created_by_title(&dest, "С датой"), "2021-02-03 04:05:06");
        assert_import_time(&dest, "Без даты", &before, &after);
        assert_import_time(&dest, "Чужой формат", &before, &after);
    }

    /// Триггер даты из промежуточной сборки мог остаться в файле базы — init
    /// обязан его убрать: само его наличие удваивает время вставки.
    #[test]
    fn init_drops_leftover_created_trigger() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        c.execute_batch(
            "CREATE TRIGGER nodes_created_default AFTER INSERT ON nodes WHEN NEW.created IS NULL
             BEGIN UPDATE nodes SET created = datetime('now', 'localtime') WHERE id = NEW.id; END;").unwrap();
        init(&c).unwrap();
        let n: i64 = c.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger'", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0, "триггер остался в базе");
    }

    /// Сортировка по дате: без даты — в конце при обоих направлениях.
    #[test]
    fn sort_by_created_puts_undated_last() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        for (t, d) in [("нет-1", None), ("2008", Some("2008-03-15 14:25:30")),
                       ("нет-2", None), ("2026", Some("2026-09-29 12:00:00"))] {
            c.execute("INSERT INTO nodes (kind, title, created) VALUES ('bookmark', ?1, ?2)", params![t, d]).unwrap();
        }
        let order = |desc: bool| -> Vec<String> {
            let mut st = c.prepare(&format!("SELECT title FROM nodes ORDER BY {}, id",
                                            sort_order_sql("created", desc))).unwrap();
            let v = st.query_map([], |r| r.get(0)).unwrap().map(|x| x.unwrap()).collect();
            v
        };
        assert_eq!(order(false), vec!["2008", "2026", "нет-1", "нет-2"]);
        assert_eq!(order(true),  vec!["2026", "2008", "нет-1", "нет-2"]);
    }

    /// Дубль из расширения — по правилу окна «Новая ссылка»: точный адрес,
    /// только живые ссылки, первое совпадение по id, с папкой, где лежит.
    #[test]
    fn find_live_bookmark_by_url_follows_new_link_rule() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let work = folder(&c, None, "Работа", 0);
        let misc = folder(&c, None, "Разное", 1);
        let gone = link(&c, Some(work), "в корзине", "https://trash.example/", 0);
        c.execute("UPDATE nodes SET deleted = 1, deleted_parent = parent, parent = NULL WHERE id = ?1",
            params![gone]).unwrap();
        let first  = link(&c, Some(misc), "первая", "https://a.example/page", 0);
        link(&c, Some(work), "вторая", "https://a.example/page", 1);
        let rooted = link(&c, None, "в корне", "https://root.example/", 2);

        let hit = find_live_bookmark_by_url(&c, "  https://a.example/page ").unwrap()
            .expect("совпадение есть");
        assert_eq!((hit.id, hit.folder_title.as_deref()),
                   (first, Some("Разное")), "первое по id, с его папкой");

        let hit = find_live_bookmark_by_url(&c, "https://root.example/").unwrap().expect("в корне");
        assert_eq!((hit.id, hit.folder_title), (rooted, None));

        assert!(find_live_bookmark_by_url(&c, "https://trash.example/").unwrap().is_none(),
                "ссылка из корзины дублем не считается");
        for other in ["https://a.example/page/", "https://A.example/page", "http://a.example/page"] {
            assert!(find_live_bookmark_by_url(&c, other).unwrap().is_none(),
                    "{other}: правило окна — точное совпадение");
        }
    }

    /// Подзапрос count обязан идти по покрывающему индексу: без него SQLite
    /// читает строку таблицы на каждую ссылку, и get_tree на 91 тыс. ссылок
    /// тратит на count больше половины времени. Ловит и пропажу индекса, и
    /// новое условие в подзапросе, которого в индексе нет.
    #[test]
    fn tree_count_uses_covering_index() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        for (trash, filter) in [(false, "WHERE (deleted IS NULL OR deleted = 0)"), (true, "WHERE deleted = 1")] {
            let sql = format!("EXPLAIN QUERY PLAN {} {filter} ORDER BY sort_idx, id", tree_select(trash));
            let mut st = c.prepare(&sql).unwrap();
            let plan: Vec<String> = st.query_map([], |r| r.get::<_, String>(3)).unwrap()
                .map(|x| x.unwrap()).collect();
            assert!(plan.iter().any(|l| l.contains("SEARCH b USING COVERING INDEX idx_parent_live")),
                "trash={trash}: подзапрос count не покрыт индексом, план: {plan:?}");
        }
    }

    /// Дети родителя в том порядке, в каком их покажет интерфейс: по sort_idx,
    /// при равенстве — по id (ровно так сортирует app.js).
    fn children(c: &Connection, parent: Option<i64>) -> Vec<(String, i64)> {
        let mut s = c.prepare(
            "SELECT title, sort_idx FROM nodes WHERE parent IS ?1 ORDER BY sort_idx, id"
        ).unwrap();
        let rows = s.query_map(params![parent], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap().filter_map(|x| x.ok()).collect();
        rows
    }

    fn titles(rows: &[(String, i64)]) -> Vec<&str> {
        rows.iter().map(|(t, _)| t.as_str()).collect()
    }

    /// Текст заметки ссылки по её названию — читается в тестах часто.
    fn note_of(c: &Connection, title: &str) -> String {
        c.query_row("SELECT note FROM nodes WHERE title=?1", params![title],
                    |r| r.get::<_, Option<String>>(0)).unwrap().unwrap_or_default()
    }

    fn id_of(c: &Connection, title: &str) -> i64 {
        c.query_row("SELECT id FROM nodes WHERE title=?1", params![title], |r| r.get(0)).unwrap()
    }

    fn dump(c: &Connection, parent: Option<i64>, label: &str) {
        println!("--- {label} ---");
        for (t, si) in children(c, parent) {
            println!("    [{si:>2}] {t}");
        }
    }

    /// Источник: всё расставлено ВРУЧНУЮ, и ручной порядок нарочно не совпадает
    /// ни с порядком создания (id), ни с алфавитом.
    fn make_src() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();

        // Корень: создаём Гамма → Альфа → Бета, а показывать надо Альфа, Бета, Гамма.
        let gamma = folder(&c, None, "Гамма", 2);
        let alpha = folder(&c, None, "Альфа", 0);
        let beta  = folder(&c, None, "Бета",  1);

        // Шесть подпапок подряд — на них ловится недетерминированность HashSet.
        // Создаются вперемешку, ручной порядок П1..П6.
        for (n, si) in [(4, 3), (1, 0), (6, 5), (2, 1), (5, 4), (3, 2)] {
            let fid = folder(&c, Some(alpha), &format!("П{n}"), si);
            // Без своей ссылки папка не «нужна» импорту и не поедет вовсе.
            link(&c, Some(fid), &format!("сс-П{n}"), &format!("https://example.com/p{n}"), 0);
        }

        // Ссылки прямо в «Альфа»: создаём сБ → сА, показывать надо сА, сБ.
        link(&c, Some(alpha), "сБ", "https://example.com/b", 7);
        link(&c, Some(alpha), "сА", "https://example.com/a", 6);

        link(&c, Some(beta),  "сВ", "https://example.com/v", 0);
        link(&c, Some(gamma), "сГ", "https://example.com/g", 0);
        c
    }

    /// Приёмник: свои записи с sort_idx 0,1,2 и в корне, и в папке назначения —
    /// без них дефект «вклинивания» не проявится.
    fn make_dest() -> (Connection, i64) {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        link(&c, None, "Свой-1", "https://own.example/1", 0);
        link(&c, None, "Свой-2", "https://own.example/2", 1);
        link(&c, None, "Свой-3", "https://own.example/3", 2);
        let dest = folder(&c, None, "Приёмник", 3);
        link(&c, Some(dest), "стар-1", "https://old.example/1", 0);
        link(&c, Some(dest), "стар-2", "https://old.example/2", 1);
        link(&c, Some(dest), "стар-3", "https://old.example/3", 2);
        (c, dest)
    }

    fn run_import(dest: &Connection, src: &Connection, dest_parent: Option<i64>) -> usize {
        let nodes = read_src_nodes(src).unwrap();
        let urls  = collect_urls(dest).unwrap();
        execute_import_from_nodes(dest, &nodes, dest_parent, &urls).unwrap()
    }

    #[test]
    fn import_keeps_source_order_and_appends_to_the_end() {
        let src = make_src();
        let (dest, dest_id) = make_dest();

        dump(&dest, Some(dest_id), "приёмник ДО импорта");
        let n = run_import(&dest, &src, Some(dest_id));
        println!("    вставлено ссылок: {n}");
        dump(&dest, Some(dest_id), "приёмник ПОСЛЕ импорта");

        let after = children(&dest, Some(dest_id));
        assert_eq!(
            titles(&after),
            vec!["стар-1", "стар-2", "стар-3", "Альфа", "Бета", "Гамма"],
            "импортированное обязано стоять В КОНЦЕ и в порядке источника"
        );
        assert_eq!(after[3].1, 3, "нумерация обязана продолжать существующую, а не начинаться с нуля");

        let alpha = id_of(&dest, "Альфа");
        dump(&dest, Some(alpha), "внутри импортированной «Альфа»");
        assert_eq!(
            titles(&children(&dest, Some(alpha))),
            vec!["П1", "П2", "П3", "П4", "П5", "П6", "сА", "сБ"],
            "папки в ручном порядке источника и выше ссылок"
        );
    }

    #[test]
    fn import_into_root_continues_root_numbering() {
        let src = make_src();
        let (dest, _) = make_dest();
        run_import(&dest, &src, None);
        dump(&dest, None, "корень приёмника ПОСЛЕ импорта в корень");

        let roots = children(&dest, None);
        assert_eq!(
            titles(&roots),
            vec!["Свой-1", "Свой-2", "Свой-3", "Приёмник", "Альфа", "Бета", "Гамма"],
            "в корне импортированное тоже обязано вставать в конец"
        );
        // Ловит `WHERE parent = ?1` вместо `IS`: у корневых parent = NULL,
        // сравнение через `=` всегда ложно, счётчик начался бы с нуля.
        assert_eq!(roots[4].1, 4, "счётчик корня обязан продолжаться");
    }

    #[test]
    fn folder_order_is_deterministic_across_runs() {
        let mut first: Option<Vec<String>> = None;
        for run in 1..=10 {
            let src = make_src();
            let (dest, dest_id) = make_dest();
            run_import(&dest, &src, Some(dest_id));
            let alpha = id_of(&dest, "Альфа");
            let order: Vec<String> = children(&dest, Some(alpha)).into_iter().map(|(t, _)| t).collect();
            println!("    прогон {run:>2}: {order:?}");
            match &first {
                None => first = Some(order),
                Some(f) => assert_eq!(&order, f, "порядок папок разошёлся на прогоне {run}"),
            }
        }
    }

    /// Сторож сдвига индексов колонок в `get_subtree`. Вместе с форматом
    /// синхронизации из запроса убрана колонка `thumb`, и если забыть
    /// перенумеровать `r.get(N)`, в заметку молча попадёт имя файла картинки —
    /// заметит это только человек, открывший выгруженный файл. Данные взяты по
    /// образцу живой базы: заметка `111222` и снимок `235.png` неразличимы
    /// глазами ровно до момента, когда одно встанет на место другого.
    #[test]
    fn export_keeps_note_and_never_leaks_thumb_name() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let root = folder(&c, None, "Папка", 0);
        let bm = link(&c, Some(root), "Ventoy", "https://ventoy.net/", 0);
        c.execute(
            "UPDATE nodes SET note = ?1, thumb = ?2 WHERE id = ?3",
            params!["здесь будет описание ссылки!", "235.png", bm],
        ).unwrap();

        let txt = export_txt(&c, root, "Заметка:").unwrap();
        println!("--- export_txt ---\n{txt}");
        assert!(txt.contains("Заметка: здесь будет описание ссылки!"),
                "заметка потерялась или подменена: {txt}");
        assert!(!txt.contains("235.png"), "в выгрузку утекло имя файла снимка: {txt}");

        let html = export_html(&c, root).unwrap();
        println!("--- export_html ---\n{html}");
        assert!(html.contains("https://ventoy.net/"), "ссылка потерялась: {html}");
        assert!(!html.contains("235.png"), "в HTML утекло имя файла снимка: {html}");
    }

    /// Значок переносится вместе со ссылкой, а соседние поля не съезжают.
    ///
    /// Два разных расширения намеренно: имя favicon — это домен ПЛЮС расширение
    /// из Content-Type ответа, поэтому у разных доменов они разные, и тест на
    /// одном `.png` не поймал бы путаницу «взяли не ту колонку». Третья ссылка
    /// с пустым favicon — тот же класс проверки с другой стороны: пустое
    /// значение обязано доехать пустым, а не подхватить соседнее.
    #[test]
    fn import_carries_favicon_and_keeps_neighbour_fields() {
        let src = Connection::open_in_memory().unwrap();
        init(&src).unwrap();
        let f = folder(&src, None, "Папка", 0);
        let a = link(&src, Some(f), "Гитхаб",  "https://github.com/",  0);
        let b = link(&src, Some(f), "Пример",  "https://example.com/", 1);
        let _ = link(&src, Some(f), "Безнач",  "https://noicon.test/", 2);
        src.execute("UPDATE nodes SET favicon='github.com.ico', note='заметка гитхаба' WHERE id=?1",
                    params![a]).unwrap();
        src.execute("UPDATE nodes SET favicon='example.com.png' WHERE id=?1", params![b]).unwrap();

        let (dest, dest_id) = make_dest();
        run_import(&dest, &src, Some(dest_id));

        let imported_folder = id_of(&dest, "Папка");
        let mut stmt = dest.prepare(
            "SELECT title, url, note, favicon, sort_idx FROM nodes
             WHERE parent IS ?1 ORDER BY sort_idx, id"
        ).unwrap();
        let rows: Vec<(String, Option<String>, Option<String>, Option<String>, i64)> = stmt
            .query_map(params![imported_folder], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            }).unwrap().filter_map(|x| x.ok()).collect();
        for row in &rows { println!("    {row:?}"); }

        // Кортежем целиком: если поля перепутаются местами, отчёт покажет,
        // ЧТО с чем, а не просто «favicon не тот».
        assert_eq!(rows[0], ("Гитхаб".to_string(), Some("https://github.com/".to_string()),
                             Some("заметка гитхаба".to_string()), Some("github.com.ico".to_string()), 0));
        assert_eq!(rows[1], ("Пример".to_string(), Some("https://example.com/".to_string()),
                             None, Some("example.com.png".to_string()), 1));
        assert_eq!(rows[2], ("Безнач".to_string(), Some("https://noicon.test/".to_string()),
                             None, None, 2));
    }

    /// «Пусто» = ни одного дочернего узла. Папка, где лежат только подпапки,
    /// пустой НЕ считается: это раздел, и высыпать в него ссылки значит менять
    /// его назначение без просьбы.
    #[test]
    fn folder_is_empty_counts_subfolders_too() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let empty    = folder(&c, None, "Пустая", 0);
        let with_bm  = folder(&c, None, "Со ссылкой", 1);
        link(&c, Some(with_bm), "ссылка", "https://a.example/", 0);
        let with_sub = folder(&c, None, "Только подпапки", 2);
        folder(&c, Some(with_sub), "Внутренняя", 0);

        assert!(folder_is_empty(&c, empty));
        assert!(!folder_is_empty(&c, with_bm));
        assert!(!folder_is_empty(&c, with_sub), "папка-раздел пустой не считается");
    }

    /// Нумерация, а не время: имя уникально по построению. Время дало бы
    /// одинаковые имена двум импортам в одну минуту.
    #[test]
    fn unique_folder_title_numbers_collisions() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        assert_eq!(unique_folder_title(&c, None, "ссылки").as_deref(), Some("ссылки"));
        folder(&c, None, "ссылки", 0);
        assert_eq!(unique_folder_title(&c, None, "ссылки").as_deref(), Some("ссылки (2)"));
        folder(&c, None, "ссылки (2)", 1);
        assert_eq!(unique_folder_title(&c, None, "ссылки").as_deref(), Some("ссылки (3)"));

        // Коллизия считается в пределах одного родителя.
        let other = folder(&c, None, "Другая", 2);
        assert_eq!(unique_folder_title(&c, Some(other), "ссылки").as_deref(), Some("ссылки"));
    }

    /// Потолок 99: дальше честный отказ, а не бесконечный подбор.
    #[test]
    fn unique_folder_title_gives_up_after_99() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        folder(&c, None, "имя", 0);
        for n in 2..=99 { folder(&c, None, &format!("имя ({n})"), n); }
        assert_eq!(unique_folder_title(&c, None, "имя"), None);
    }

    /// Целевая папка пуста — контейнер не создаётся, ссылки ложатся прямо в неё.
    #[test]
    fn url_list_without_container_goes_into_the_folder_itself() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let target = folder(&c, None, "Пустая", 0);
        let res = import_txt_urls(&c, "https://a.example/\nhttps://b.example/\n", None, Some(target)).unwrap();

        assert_eq!((res.folders, res.links, res.skipped), (0, 2, 0));
        assert!(res.folder.is_none(), "контейнера быть не должно");
        assert_eq!(titles(&children(&c, Some(target))),
                   vec!["https://a.example/", "https://b.example/"]);
    }

    /// КРАСНЫЙ на коде до правки: контейнер вставлялся с `sort_idx = 0`
    /// и вклинивался перед содержимым непустой папки — выходило
    /// ["стар-1", "ссылки", "стар-2", "стар-3"]. Тот же класс, что `531d8aa`.
    #[test]
    fn url_list_container_goes_to_the_end() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let target = folder(&c, None, "Непустая", 0);
        link(&c, Some(target), "стар-1", "https://old.example/1", 0);
        link(&c, Some(target), "стар-2", "https://old.example/2", 1);
        link(&c, Some(target), "стар-3", "https://old.example/3", 2);

        let res = import_txt_urls(&c, "https://a.example/\n", Some("ссылки"), Some(target)).unwrap();
        assert_eq!(res.folder.as_deref(), Some("ссылки"));
        assert_eq!(titles(&children(&c, Some(target))),
                   vec!["стар-1", "стар-2", "стар-3", "ссылки"]);
    }

    /// Импорт «из меню», когда папка не выбрана: контейнер в корне и тоже
    /// в конец, а не поверх существующих корневых записей.
    #[test]
    fn url_list_into_root_appends_container() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        link(&c, None, "своя-1", "https://own.example/1", 0);
        link(&c, None, "своя-2", "https://own.example/2", 1);

        import_txt_urls(&c, "https://a.example/\n", Some("ссылки"), None).unwrap();
        assert_eq!(titles(&children(&c, None)), vec!["своя-1", "своя-2", "ссылки"]);
    }

    /// Раньше возврат был одним числом, и строка, не подошедшая ни под одно
    /// правило, исчезала бесследно: «файл разобран» не отличалось от «половина
    /// пропала». Здесь мусорных строк две, плюс заметка-сирота — она идёт
    /// раньше первой ссылки, приписать её некому, и это отдельная ветка кода.
    #[test]
    fn our_txt_counts_folders_links_and_skipped() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let text = concat!(
            "[Закладки]\n",
            "  Заметка: сирота, до первой ссылки\n",
            "Ventoy - https://ventoy.net/\n",
            "  Заметка: описание\n",
            "просто строка без ничего\n",
            "ещё мусор\n",
        );
        let res = import_txt(&c, text, None).unwrap();

        assert_eq!((res.folders, res.links, res.skipped), (1, 1, 3),
                   "две мусорные строки плюс заметка-сирота");
        assert!(res.folder.is_none(), "у нашего формата контейнера нет — имена из файла");
        // Нормальная заметка при этом доехала: она не считается ни ссылкой,
        // ни пропуском.
        assert_eq!(
            c.query_row("SELECT note FROM nodes WHERE title='Ventoy'", [], |r| r.get::<_, String>(0)).unwrap(),
            "описание");
    }

    /// Строка, которую парсер не признал своей, НЕ должна сбрасывать контекст
    /// папок. Раньше выталкивание стека шло для каждой непустой строки, до
    /// разбора: мусор с нулевым отступом выталкивал все папки, и всё, что шло
    /// ниже, ложилось в корень. Мусор в конце файла добавлен намеренно —
    /// чтобы зелёный не получался просто потому, что ломать после него нечего.
    #[test]
    fn stray_line_keeps_folder_context() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let text = concat!(
            "[Корень]\n",
            "[Папка]\n",
            "  Ссылка1 - https://a.example/\n",
            "случайная строка, которую парсер не знает\n",
            "  Ссылка2 - https://b.example/\n",
            "мусор в самом конце файла\n",
        );
        let res = import_txt(&c, text, None).unwrap();

        let folder_id = id_of(&c, "Папка");
        assert_eq!(titles(&children(&c, Some(folder_id))), vec!["Ссылка1", "Ссылка2"],
                   "обе ссылки обязаны остаться в своей папке");
        assert_eq!(titles(&children(&c, Some(id_of(&c, "Корень")))), vec!["Папка"],
                   "в корне выгрузки только папка, ссылок туда попадать не должно");
        assert_eq!(res.skipped, 2, "обе мусорные строки посчитаны");
    }

    /// Через этот тест проходят обе правки формата. Сейчас (починка стека)
    /// хвост многострочной заметки ещё теряется — он уходит в `skipped`, — но
    /// структура ниже уже не рушится. Когда появится продолжение с отступом,
    /// ожидание `skipped` сменится с 1 на 0: менять надо именно это число,
    /// а не заводить рядом второй тест, иначе в истории не видно перехода.
    #[test]
    fn multiline_note_does_not_break_structure_below() {
        let src = Connection::open_in_memory().unwrap();
        init(&src).unwrap();
        let root = folder(&src, None, "Закладки", 0);
        let work = folder(&src, Some(root), "Работа", 0);
        let a = link(&src, Some(work), "Ventoy", "https://ventoy.net/", 0);
        link(&src, Some(work), "Rust", "https://rust-lang.org/", 1);
        src.execute("UPDATE nodes SET note = ?1 WHERE id = ?2",
                    params!["первая строка\nвторая строка", a]).unwrap();

        let txt = export_txt(&src, root, "Заметка:").unwrap();
        let dest = Connection::open_in_memory().unwrap();
        init(&dest).unwrap();
        let res = import_txt(&dest, &txt, None).unwrap();

        assert_eq!(titles(&children(&dest, Some(id_of(&dest, "Работа")))),
                   vec!["Ventoy", "Rust"],
                   "ссылка после многострочной заметки обязана остаться в своей папке");
        // Ожидание сменилось с 1 на 0 вместе с продолжением заметки: хвост
        // больше не теряется. Тест намеренно тот же, а не новый рядом —
        // так в истории видно, что именно изменилось.
        assert_eq!(res.skipped, 0, "хвост заметки теперь доезжает");
        assert_eq!(note_of(&dest, "Ventoy"), "первая строка\nвторая строка");
    }

    /// Продолжение остаётся текстом, что бы в нём ни было. Правило работает
    /// по отступу, содержимое не разглядывается: иначе «цена - 100 рублей»
    /// стала бы ссылкой, а «[в скобках]» — папкой.
    #[test]
    fn note_continuation_is_text_whatever_it_looks_like() {
        let src = Connection::open_in_memory().unwrap();
        init(&src).unwrap();
        let root = folder(&src, None, "Закладки", 0);
        let a = link(&src, Some(root), "Ventoy", "https://ventoy.net/", 0);
        src.execute("UPDATE nodes SET note = ?1 WHERE id = ?2",
            params!["первая строка\nцена - 100 рублей\n[в скобках]", a]).unwrap();

        let txt = export_txt(&src, root, "Заметка:").unwrap();
        let dest = Connection::open_in_memory().unwrap();
        init(&dest).unwrap();
        let res = import_txt(&dest, &txt, None).unwrap();

        assert_eq!((res.folders, res.links, res.skipped), (1, 1, 0),
                   "продолжение не должно превращаться ни в ссылку, ни в папку");
        assert_eq!(note_of(&dest, "Ventoy"), "первая строка\nцена - 100 рублей\n[в скобках]");
    }

    /// Нарастающий отступ продолжения: заметка на одном уровне, продолжения
    /// глубже и ещё глубже. Сравнение идёт с отступом ЗАМЕТКИ, поэтому вторая
    /// строка не начинает новое состояние, а текст собирается по порядку.
    #[test]
    fn note_continuation_survives_growing_indent() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let text = concat!(
            "[Закладки]\n",
            "  [Работа]\n",
            "    Ventoy - https://ventoy.net/\n",
            "      Заметка: первая\n",
            "        вторая\n",
            "          третья\n",
            "    Rust - https://rust-lang.org/\n",
        );
        let res = import_txt(&c, text, None).unwrap();

        assert_eq!(res.skipped, 0);
        assert_eq!(note_of(&c, "Ventoy"), "первая\nвторая\nтретья");
        assert_eq!(titles(&children(&c, Some(id_of(&c, "Работа")))), vec!["Ventoy", "Rust"],
                   "ссылка после продолжений осталась в своей папке");
    }

    /// Продолжение не крадёт следующую ссылку: строка с отступом не глубже
    /// заметки снова разбирается как структурная.
    #[test]
    fn note_continuation_stops_at_shallower_line() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let text = concat!(
            "[Закладки]\n",
            "Ventoy - https://ventoy.net/\n",
            "  Заметка: описание\n",
            "Rust - https://rust-lang.org/\n",
        );
        let res = import_txt(&c, text, None).unwrap();

        assert_eq!((res.links, res.skipped), (2, 0));
        assert_eq!(note_of(&c, "Ventoy"), "описание");
        assert_eq!(
            c.query_row("SELECT note FROM nodes WHERE title='Rust'", [],
                        |r| r.get::<_, Option<String>>(0)).unwrap(),
            None, "заметка не должна перетечь на следующую ссылку");
    }

    /// Заметка — последняя строка файла: буфер записывается ПОСЛЕ цикла.
    /// Классическое место, где теряется последний элемент.
    #[test]
    fn note_at_the_very_end_of_file_is_saved() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let text = concat!(
            "[Закладки]\n",
            "Ventoy - https://ventoy.net/\n",
            "  Заметка: первая\n",
            "    вторая, и файл на этом кончается\n",
        );
        let res = import_txt(&c, text, None).unwrap();

        assert_eq!(res.skipped, 0);
        assert_eq!(note_of(&c, "Ventoy"), "первая\nвторая, и файл на этом кончается");
    }

    /// Старый файл: продолжение лежит в нулевой колонке. Структура цела
    /// (`c8570f6`), хвост уходит в `skipped` — восстановить его нельзя,
    /// он неотличим от постороннего текста.
    ///
    /// ⚠️ Этот тест зелёный и ДО правки: он про совместимость, а не про
    /// сегодняшнее изменение.
    #[test]
    fn old_export_with_flat_continuation_still_imports() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let text = concat!(
            "[Закладки]\n",
            "[Работа]\n",
            "  Ventoy - https://ventoy.net/\n",
            "  Заметка: первая строка\n",
            "вторая строка старого формата\n",
            "  Rust - https://rust-lang.org/\n",
        );
        let res = import_txt(&c, text, None).unwrap();

        assert_eq!(titles(&children(&c, Some(id_of(&c, "Работа")))), vec!["Ventoy", "Rust"]);
        assert_eq!(note_of(&c, "Ventoy"), "первая строка");
        assert_eq!(res.skipped, 1, "хвост старого формата не восстановить");
    }

    /// Круг экспорт → импорт на метке каждого вшитого языка: экспорт пишет
    /// метку языка интерфейса, разбор узнаёт любую вшитую — файл, выгруженный
    /// на английском, читается на русском и наоборот.
    #[test]
    fn txt_roundtrip_with_every_embedded_label() {
        for label in ["Заметка:", "Note:", "Нотатка:"] {
            let src = Connection::open_in_memory().unwrap();
            init(&src).unwrap();
            let root = folder(&src, None, "Закладки", 0);
            let work = folder(&src, Some(root), "Работа", 0);
            let a = link(&src, Some(work), "Ventoy", "https://ventoy.net/", 0);
            link(&src, Some(work), "Rust", "https://rust-lang.org/", 1);
            src.execute("UPDATE nodes SET note = ?1 WHERE id = ?2",
                        params!["первая\nвторая - не ссылка\n[не папка]", a]).unwrap();

            let txt = export_txt(&src, root, label).unwrap();
            assert!(txt.contains(&format!("    {label} первая\n")), "{label}: метка не та:\n{txt}");

            let dest = Connection::open_in_memory().unwrap();
            init(&dest).unwrap();
            let res = import_txt(&dest, &txt, None).unwrap();
            assert_eq!((res.folders, res.links, res.skipped), (2, 2, 0), "{label}");
            assert_eq!(note_of(&dest, "Ventoy"), "первая\nвторая - не ссылка\n[не папка]", "{label}");
            assert_eq!(titles(&children(&dest, Some(id_of(&dest, "Работа")))), vec!["Ventoy", "Rust"], "{label}");
        }
    }

    /// Заметка с пустой первой строкой: экспорт пишет «Заметка: » с пробелом
    /// в конце, разбор срезает его — и строка «Заметка:» без пробела раньше
    /// не узнавалась: она уходила в «не разобрано», продолжение — следом.
    #[test]
    fn note_with_empty_first_line_survives_roundtrip() {
        for label in ["Заметка:", "Note:", "Нотатка:"] {
            let src = Connection::open_in_memory().unwrap();
            init(&src).unwrap();
            let root = folder(&src, None, "Закладки", 0);
            let a = link(&src, Some(root), "Ventoy", "https://ventoy.net/", 0);
            link(&src, Some(root), "Rust", "https://rust-lang.org/", 1);
            src.execute("UPDATE nodes SET note = ?1 WHERE id = ?2", params!["\nвторая\nтретья", a]).unwrap();

            let txt = export_txt(&src, root, label).unwrap();
            let dest = Connection::open_in_memory().unwrap();
            init(&dest).unwrap();
            let res = import_txt(&dest, &txt, None).unwrap();
            assert_eq!((res.links, res.skipped), (2, 0), "{label}:\n{txt}");
            // Пустая первая строка доезжает: с неё начинается заметка, а не
            // разрыв внутри (пустые строки внутри не сохраняются — 18.08.2026).
            assert_eq!(note_of(&dest, "Ventoy"), "\nвторая\nтретья", "{label}");
            assert!(looks_like_our_txt(&format!("Ventoy - https://ventoy.net/\n  {label}\n    вторая\n")), "{label}");
        }
    }

    /// Русский экспорт побайтно прежний: метка `Заметка:` и раскладка те же,
    /// что писали 2.3.4 и раньше. ⚠️ Сторож: зелёный и до правки.
    #[test]
    fn ru_txt_export_is_byte_identical() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let root = folder(&c, None, "Закладки", 0);
        let a = link(&c, Some(root), "Ventoy", "https://ventoy.net/", 0);
        c.execute("UPDATE nodes SET note = 'раз\nдва' WHERE id = ?1", params![a]).unwrap();
        assert_eq!(export_txt(&c, root, "Заметка:").unwrap(),
                   "[Закладки]\nVentoy - https://ventoy.net/\n  Заметка: раз\n    два\n");
    }

    /// Файл с «Note:» читается, каким бы ни был язык интерфейса: метки
    /// разбора — все вшитые, а не только текущего языка.
    #[test]
    fn note_label_of_another_language_is_read() {
        for label in ["Note:", "Нотатка:"] {
            let c = Connection::open_in_memory().unwrap();
            init(&c).unwrap();
            let text = format!("[Закладки]\nVentoy - https://ventoy.net/\n  {label} описание\n    дальше\n");
            let res = import_txt(&c, &text, None).unwrap();
            assert_eq!((res.links, res.skipped), (1, 0), "{label}");
            assert_eq!(note_of(&c, "Ventoy"), "описание\nдальше", "{label}");
        }
    }

    /// Старый файл с «Заметка:» читается и при английском интерфейсе.
    /// ⚠️ Сторож нового кода: нынешний разбор от языка не зависит и зелёный
    /// и до правки; красным его делает порча «узнавать только метку текущего
    /// языка» (проверено при коммите).
    #[test]
    fn legacy_note_label_is_read_on_any_ui_language() {
        assert!(crate::i18n::note_labels().iter().any(|l| l == "Заметка:"));
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let res = import_txt(&c, "[Закладки]\nVentoy - https://ventoy.net/\n  Заметка: описание\n", None).unwrap();
        assert_eq!((res.links, res.skipped), (1, 0));
        assert_eq!(note_of(&c, "Ventoy"), "описание");
    }

    /// Строка, начинающаяся с метки, в простом списке ссылок не делает его
    /// «нашим форматом»: метка — признак, только под строкой «Название - URL»
    /// и глубже её, как пишет экспорт. Иначе первая строка списка стала бы
    /// именем папки, а адреса ушли бы в «не разобрано».
    #[test]
    fn plain_list_with_label_line_stays_plain() {
        for label in ["Заметка:", "Note:", "Нотатка:"] {
            let text = format!("https://a.example/\n{label} проверить позже\n  {label} и это\nhttps://b.example/\n");
            assert!(!looks_like_our_txt(&text), "{label}");
        }
    }

    /// Файл без первой строки `[…]`: ссылка и заметка под ней с любой
    /// вшитой меткой — наш формат.
    #[test]
    fn cut_file_with_link_and_note_is_ours_for_every_label() {
        for label in ["Заметка:", "Note:", "Нотатка:"] {
            assert!(looks_like_our_txt(&format!("Ventoy - https://ventoy.net/\n  {label} описание\n")), "{label}");
        }
    }

    /// Ссылка, название которой начинается с метки, остаётся ссылкой: на
    /// глубине ссылки строка с « - » — ссылка. С «Note:» такие названия
    /// обычны («Note: …» у английских страниц), раньше ссылка пропадала.
    #[test]
    fn link_titled_like_a_note_stays_a_link() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let text = concat!(
            "[Закладки]\n",
            "Ventoy - https://ventoy.net/\n",
            "Note: итоги - https://n.example/\n",
            "Заметка: план - https://z.example/\n",
            "  Note: заметка к плану\n",
        );
        let res = import_txt(&c, text, None).unwrap();
        assert_eq!((res.links, res.skipped), (3, 0));
        assert_eq!(titles(&children(&c, Some(id_of(&c, "Закладки")))),
                   vec!["Ventoy", "Note: итоги", "Заметка: план"]);
        assert_eq!(note_of(&c, "Заметка: план"), "заметка к плану");
    }

    #[test]
    fn format_detection_both_ways_and_its_known_limit() {
        // Наш экспорт — по первой строке в скобках.
        assert!(looks_like_our_txt("[Закладки]\nVentoy - https://ventoy.net/\n"));
        // Файл, у которого первую строку срезали руками, ловит подстраховка.
        assert!(looks_like_our_txt("Ventoy - https://ventoy.net/\n  Заметка: описание\n"));

        // Список ссылок — не наш формат ни при каких условиях.
        assert!(!looks_like_our_txt("https://a.example/\nhttps://b.example/\n"));
        assert!(!looks_like_our_txt("# комментарий\nhttps://a.example/\n"));
        assert!(!looks_like_our_txt(""));

        // ⚠️ ЗАФИКСИРОВАННОЕ ОГРАНИЧЕНИЕ, а не забытый случай: голый IPv6 без
        // схемы первой строкой принимается за наш формат. В списках так не
        // пишут — адрес идёт со схемой, а `http://[2001:db8::1]/` начинается
        // с `http`. Тест закрепляет поведение, чтобы смена была осознанной.
        assert!(looks_like_our_txt("[2001:db8::1]\nhttps://a.example/\n"));
    }

    /// Круг «`export_txt` → `db::import_txt`»: структура, названия, адреса
    /// и заметки обязаны доехать.
    ///
    /// ⚠️ ЭТОТ ТЕСТ НЕ ДОКАЗЫВАЕТ ПРАВКУ, РАДИ КОТОРОЙ НАПИСАН, и был зелёным
    /// до неё. Дефект 2.3.2 был не в разборе, а в ПОДКЛЮЧЕНИИ: команда
    /// `import_txt` существовала и работала, но ни один пункт меню её не звал —
    /// в интерфейсе висел только разбор списка URL (`import_txt_urls`), который
    /// наш же экспорт превращал в мусор: 7 строк → 7 «закладок», ни одного
    /// настоящего адреса, ноль папок, ноль заметок. Rust-тест до слоя JS
    /// не достаёт, и никакой тест здесь этого поймать не мог.
    ///
    /// Сторожит он другое, и это тоже нужно: **пару форматов**. Поменяет кто-то
    /// `export_txt`, не тронув парсер, — покраснеет здесь, а не у человека,
    /// который через полгода откроет выгруженный файл.
    #[test]
    fn txt_roundtrip_keeps_folders_and_notes() {
        let src = Connection::open_in_memory().unwrap();
        init(&src).unwrap();
        let root = folder(&src, None, "Закладки", 0);
        let work = folder(&src, Some(root), "Работа", 0);
        let a = link(&src, Some(work), "Ventoy", "https://ventoy.net/", 0);
        link(&src, Some(work), "Rust", "https://rust-lang.org/", 1);
        let b = link(&src, Some(root), "Пример", "https://example.com/", 1);
        src.execute("UPDATE nodes SET note='здесь будет описание' WHERE id=?1", params![a]).unwrap();
        src.execute("UPDATE nodes SET note='проверка заметки 12345' WHERE id=?1", params![b]).unwrap();

        let txt = export_txt(&src, root, "Заметка:").unwrap();
        println!("--- export_txt ---\n{txt}");

        let dest = Connection::open_in_memory().unwrap();
        init(&dest).unwrap();
        let n = import_txt(&dest, &txt, None).unwrap();
        println!("итог разбора: {n:?}");

        // Корень выгрузки воссоздан как папка.
        let new_root = id_of(&dest, "Закладки");
        assert_eq!(titles(&children(&dest, Some(new_root))), vec!["Работа", "Пример"],
                   "подпапка и ссылка корня должны лежать в воссозданной папке");

        // Подпапка со своими ссылками — вложенность не потерялась.
        let new_work = id_of(&dest, "Работа");
        assert_eq!(titles(&children(&dest, Some(new_work))), vec!["Ventoy", "Rust"]);

        // Адреса и заметки.
        let got = |title: &str| -> (Option<String>, Option<String>) {
            dest.query_row("SELECT url, note FROM nodes WHERE title=?1", params![title],
                           |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
        };
        assert_eq!(got("Ventoy"), (Some("https://ventoy.net/".into()),
                                   Some("здесь будет описание".into())));
        assert_eq!(got("Rust"),   (Some("https://rust-lang.org/".into()), None));
        assert_eq!(got("Пример"), (Some("https://example.com/".into()),
                                   Some("проверка заметки 12345".into())));
    }

    /// Дата рисунка в строке состояния — visited из ua.dat. В get_tree и
    /// get_nodes она обязана прийти в общем формате (JS показывает её через
    /// formatCreated как «ДД.ММ.ГГГГ чч:мм»), неразобранная — как есть.
    #[test]
    fn visited_comes_as_iso() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let a = link(&c, None, "a", "https://a.ru", 0);
        let b = link(&c, None, "b", "https://b.ru", 1);
        let n = link(&c, None, "n", "https://n.ru", 2);
        c.execute("UPDATE nodes SET visited = '251208143005' WHERE id = ?1", params![a]).unwrap();
        c.execute("UPDATE nodes SET visited = 'мусор' WHERE id = ?1", params![b]).unwrap();
        let tree = get_tree(&c).unwrap();
        let v = |id: i64| tree.iter().find(|t| t.id == id).unwrap().visited.clone();
        assert_eq!(v(a).as_deref(), Some("2008-12-25 14:30:05"));
        assert_eq!(v(b).as_deref(), Some("мусор"));
        assert_eq!(v(n), None);
        let one = get_nodes(&c, &[a]).unwrap();
        assert_eq!(one[0].visited.as_deref(), Some("2008-12-25 14:30:05"));
    }

    /// Новый снимок: visited от старого обязана пропасть, иначе внизу осталась
    /// бы дата снимка из ua.dat. Соседние ссылки не трогаются.
    #[test]
    fn set_thumb_clears_visited() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let a = link(&c, None, "a", "https://a.ru", 0);
        let b = link(&c, None, "b", "https://b.ru", 1);
        c.execute("UPDATE nodes SET visited = '251208143005', thumb = 'old.png'", []).unwrap();
        assert_eq!(set_thumb(&c, a, &format!("{a}.png")).unwrap(), 1);
        let row = |id: i64| -> (Option<String>, Option<String>) {
            c.query_row("SELECT thumb, visited FROM nodes WHERE id = ?1", params![id],
                        |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
        };
        assert_eq!(row(a), (Some(format!("{a}.png")), None));
        assert_eq!(row(b), (Some("old.png".into()), Some("251208143005".into())));
        assert_eq!(set_thumb(&c, 9999, "x.png").unwrap(), 0);
    }

    /// Остатки удалений: родителя в базе нет. Уходят в корзину с содержимым;
    /// папка, ещё лежащая в корзине, и её содержимое не меняются.
    #[test]
    fn orphans_go_to_trash() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let live = folder(&c, None, "Живая", 0);
        let l_live = link(&c, Some(live), "Л", "https://live.example", 0);
        // Удалена прежним Del: сама в корзине, содержимое живое.
        let trashed = folder(&c, None, "В корзине", 1);
        let l_trashed = link(&c, Some(trashed), "Т", "https://t.example", 0);
        c.execute("UPDATE nodes SET deleted = 1, deleted_parent = parent, parent = NULL WHERE id = ?1", params![trashed]).unwrap();
        // Папка удалена прежним Del, корзина очищена: 9999 в базе нет.
        let lost = folder(&c, Some(9999), "Остаток", 0);
        let l_lost = link(&c, Some(lost), "О1", "https://o1.example", 0);
        let l_lost2 = link(&c, Some(9999), "О2", "https://o2.example", 1);
        let dump = |ids: &[i64]| -> Vec<(i64, Option<i64>, i64, Option<i64>)> {
            ids.iter().map(|id| c.query_row(
                "SELECT id, parent, COALESCE(deleted, 0), deleted_parent FROM nodes WHERE id = ?1", [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap()).collect()
        };
        let kept = [live, l_live, trashed, l_trashed];
        let before = dump(&kept);

        assert_eq!(orphans_to_trash(&c).unwrap(), 3, "остаток-папка с ссылкой и отдельная ссылка");
        assert_eq!(dump(&[lost, l_lost, l_lost2]),
            vec![(lost, None, 1, None), (l_lost, Some(lost), 1, None), (l_lost2, None, 1, None)]);
        assert_eq!(dump(&kept), before, "остальное не тронуто");
        assert_eq!(orphans_to_trash(&c).unwrap(), 0, "повторно — нечего");
        assert_eq!(get_trash(&c).unwrap().iter().filter(|n| n.id == lost).map(|n| n.count).collect::<Vec<_>>(), vec![1]);
    }

    /// Кольцо из папок — не остаток: родители на месте, обход не зависает.
    #[test]
    fn orphans_skip_cycles() {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        let a = folder(&c, None, "A", 0);
        let b = folder(&c, Some(a), "B", 0);
        c.execute("UPDATE nodes SET parent = ?1 WHERE id = ?2", params![b, a]).unwrap();
        assert_eq!(orphans_to_trash(&c).unwrap(), 0);
    }

    /// Дерево живых узлов строками «путь | название | адрес» — для сравнения
    /// базы до выгрузки и после обратного импорта.
    fn paths(c: &Connection) -> Vec<String> {
        let nodes = get_tree(c).unwrap();
        let path = |mut p: Option<i64>| {
            let mut out = Vec::new();
            while let Some(id) = p {
                let n = nodes.iter().find(|n| n.id == id).unwrap();
                out.insert(0, n.title.clone());
                p = n.parent;
            }
            out.join("/")
        };
        let mut v: Vec<String> = nodes.iter()
            .map(|n| format!("{} | {} | {}", path(n.parent), n.title, n.url.as_deref().unwrap_or("папка")))
            .collect();
        v.sort();
        v
    }

    fn mem() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        init(&c).unwrap();
        c
    }

    /// «Перенос → Экспорт»: все папки верхнего уровня и ссылки в корне, без корзины.
    #[test]
    fn export_all_takes_whole_collection_without_trash() {
        let src = mem();
        let a = folder(&src, None, "Первая", 0);
        link(&src, Some(a), "a", "https://a.example/", 0);
        let b = folder(&src, None, "Вторая", 1);
        let b2 = folder(&src, Some(b), "Вложенная", 0);
        link(&src, Some(b2), "b", "https://b.example/", 0);
        link(&src, None, "в корне", "https://root.example/", 2);
        let want = paths(&src);
        let gone = folder(&src, None, "Удалённая", 3);
        link(&src, Some(gone), "x", "https://trash.example/", 0);
        let gone_link = link(&src, None, "y", "https://trash2.example/", 4);
        src.execute("UPDATE nodes SET deleted = 1 WHERE id IN (?1, ?2) OR parent = ?1", params![gone, gone_link]).unwrap();

        let html = export_all_html(&src, "Закладки").unwrap();
        assert!(!html.contains("trash"), "корзина в HTML: {html}");
        let dest = mem();
        import_html(&dest, &html, None).unwrap();
        assert_eq!(paths(&dest), want, "HTML: коллекция вернулась не целиком");

        let txt = export_all_txt(&src, "Закладки", "Заметка:").unwrap();
        assert!(!txt.contains("trash"), "корзина в TXT: {txt}");
        let dest = mem();
        let res = import_txt(&dest, &txt, None).unwrap();
        assert_eq!((res.links, res.folders, res.skipped), (3, 4, 0), "TXT: {txt}");
        assert!(paths(&dest).contains(&"Закладки | в корне | https://root.example/".to_string()), "{:?}", paths(&dest));
    }

    /// Знаки разметки в названиях и адресах возвращаются без изменений.
    #[test]
    fn html_roundtrip_keeps_markup_characters() {
        let src = mem();
        let root = folder(&src, None, "R&D <отдел> \"А\"", 0);
        for (i, (t, u)) in [
            ("Тег </A> и <b>жирный</b>", "https://a.example/?a=1&b=2&copy=3"),
            ("&amp; &lt; это текст", "https://b.example/?q=\"x\"&amp;y"),
            ("it's > всё", "https://c.example/'q'"),
        ].iter().enumerate() {
            link(&src, Some(root), t, u, i as i64);
        }
        let sub = folder(&src, Some(root), "</H3>", 9);
        link(&src, Some(sub), "", "https://d.example/", 0);
        let dest = mem();
        import_html(&dest, &export_html(&src, root).unwrap(), None).unwrap();
        // Файл с одной папкой возвращает её содержимое; имя корня — в <H1>.
        let mut want: Vec<String> = paths(&src).into_iter().filter(|l| !l.starts_with(" | "))
            .map(|l| l.replacen("R&D <отдел> \"А\"", "", 1).trim_start_matches('/').to_string()).collect();
        want.sort();
        assert_eq!(paths(&dest), want);
    }

    #[test]
    fn txt_untitled_link_returns() {
        let src = mem();
        let root = folder(&src, None, "Папка", 0);
        let a = link(&src, Some(root), "", "https://a.example/", 0);
        src.execute("UPDATE nodes SET note = 'заметка' WHERE id = ?1", [a]).unwrap();
        let sub = folder(&src, Some(root), "Вложенная", 1);
        link(&src, Some(sub), "", "https://b.example/", 0);
        link(&src, Some(sub), "Обычная", "https://c.example/", 1);
        let txt = export_txt(&src, root, "Заметка:").unwrap();
        let dest = mem();
        let res = import_txt(&dest, &txt, None).unwrap();
        assert_eq!((res.links, res.skipped), (3, 0), "{txt}");
        assert_eq!(paths(&dest), paths(&src));
        let note: Option<String> = dest.query_row("SELECT note FROM nodes WHERE url = 'https://a.example/'", [], |r| r.get(0)).unwrap();
        assert_eq!(note.as_deref(), Some("заметка"));
        // Хвост старой заметки в нулевой колонке ссылкой не становится.
        let res = import_txt(&mem(), "[П]\nA - https://a.example/\n  Заметка: список\n- молоко\n - купить хлеб\n", None).unwrap();
        assert_eq!((res.links, res.skipped), (1, 2));
    }

    #[test]
    fn html_import_decodes_entities() {
        let c = mem();
        import_html(&c, "<DL><p>\n<DT><H3>R&amp;D</H3>\n<DL><p>\n\
            <DT><A HREF=\"https://a.example/?a=1&amp;b=2&copy=3\">&laquo;&#1040;&#x411;&raquo; &apos;&mdash;&nbsp;&amp;lt; &unknown; AT&T</A>\n</DL><p>\n</DL><p>", None).unwrap();
        let (t, u): (String, String) = c.query_row("SELECT title, url FROM nodes WHERE kind='bookmark'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(u, "https://a.example/?a=1&b=2&copy=3");
        assert_eq!(t, "«АБ» '—\u{a0}&lt; &unknown; AT&T");
        assert_eq!(id_of(&c, "R&D"), 1);
    }

    /// Весь файл одной строкой; закладки после закрытой папки — уровнем выше.
    #[test]
    fn html_import_reads_single_line_file() {
        let multi = "<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n<DL><p>\n\
            <DT><H3 ADD_DATE=\"1600000000\">Папка</H3>\n<DL><p>\n<DT><A HREF=\"https://a.example/\" ADD_DATE=\"1600000000\">A</A>\n\
            <DT><H3>Внутри</H3>\n<DL><p>\n<DT><a href='https://b.example/'>B</a>\n</DL><p>\n</DL><p>\n\
            <DT><A HREF=\"https://c.example/\" ICON=\"data:image/png;base64,AA>BB==\">C</A>\n</DL><p>\n";
        let want = vec![" | C | https://c.example/", " | Папка | папка", "Папка | A | https://a.example/",
                        "Папка | Внутри | папка", "Папка/Внутри | B | https://b.example/"];
        for text in [multi.to_string(), multi.replace('\n', "")] {
            let c = mem();
            assert_eq!(import_html(&c, &text, None).unwrap(), 5);
            assert_eq!(paths(&c), want);
            let secs: i64 = c.query_row("SELECT strftime('%s', created, 'utc') + 0 FROM nodes WHERE title='A'", [], |r| r.get(0)).unwrap();
            assert_eq!(secs, 1_600_000_000);
        }
    }

    /// Метки Firefox лежат папками в служебной «tags» — второй раз ссылки не приходят.
    #[test]
    fn firefox_tags_not_imported_twice() {
        let p = std::env::temp_dir().join(format!("ua_ff_tags_{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&p);
        {
            let f = Connection::open(&p).unwrap();
            f.execute_batch("CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT);
                CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, parent INTEGER, type INTEGER,
                    title TEXT, fk INTEGER, position INTEGER, dateAdded INTEGER, guid TEXT);
                INSERT INTO moz_places VALUES (10, 'https://a.example/');
                INSERT INTO moz_bookmarks VALUES (1, 0, 2, '', NULL, 0, NULL, 'root________'),
                    (2, 1, 2, 'menu', NULL, 0, NULL, 'menu________'), (4, 1, 2, 'tags', NULL, 1, NULL, 'tags________'),
                    (5, 2, 1, 'A', 10, 0, NULL, 'aaaaaaaaaaaa'), (6, 4, 2, 'метка', NULL, 0, NULL, 'bbbbbbbbbbbb'),
                    (7, 6, 1, NULL, 10, 0, NULL, 'cccccccccccc'),
                    (8, 2, 2, 'tags', NULL, 1, NULL, 'dddddddddddd'), (9, 8, 1, 'B', 10, 0, NULL, 'eeeeeeeeeeee');").unwrap();
        }
        let c = mem();
        let res = import_firefox(&c, p.to_str().unwrap(), "Firefox");
        let _ = std::fs::remove_file(&p);
        assert_eq!(res.unwrap(), (2, 2), "{:?}", paths(&c));
        assert_eq!(paths(&c), vec![" | Firefox | папка", "Firefox | menu | папка", "Firefox/menu | A | https://a.example/",
            "Firefox/menu | tags | папка", "Firefox/menu/tags | B | https://a.example/"], "своя папка «tags» остаётся");
    }

    #[test]
    fn search_ignores_case_and_trash() {
        let c = mem();
        let f = folder(&c, None, "ЁЛКИ и Палки", 0);
        let a = link(&c, Some(f), "Рецепты Борща", "https://A.example/Путь", 0);
        c.execute("UPDATE nodes SET note = 'Привет, МИР' WHERE id = ?1", [a]).unwrap();
        let pct = link(&c, Some(f), "скидка 100%", "https://b.example/", 1);
        let gone = folder(&c, None, "рецепты из корзины", 1);
        let inner = link(&c, Some(gone), "рецепты внутри", "https://c.example/", 0);
        c.execute("UPDATE nodes SET deleted = 1 WHERE id IN (?1, ?2)", params![gone, inner]).unwrap();
        c.execute("UPDATE nodes SET deleted = NULL WHERE id = ?1", [pct]).unwrap();
        let ids = |q: &str, t, u, n| search_bookmarks(&c, q, t, u, n).unwrap().iter().map(|r| r.id).collect::<Vec<_>>();
        assert_eq!(ids("рецепты", true, true, true), vec![a]);
        assert_eq!(ids("БОРЩА", true, false, false), vec![a]);
        assert_eq!(ids("ёлки", true, true, true), vec![f]);
        assert_eq!(ids("a.EXAMPLE/путь", false, true, false), vec![a]);
        assert_eq!(ids("мир", false, false, true), vec![a]);
        assert!(ids("мир", true, true, false).is_empty());
        assert_eq!(ids("0%", true, true, true), vec![pct], "знак % — просто знак");
    }


    /// Старую папку перенесли внутрь новой: id родителя больше, чем у неё самой.
    #[test]
    fn firefox_old_folder_inside_newer_is_kept() {
        let p = std::env::temp_dir().join(format!("ua_ff_moved_{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&p);
        Connection::open(&p).unwrap().execute_batch("CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT);
            CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, parent INTEGER, type INTEGER,
                title TEXT, fk INTEGER, position INTEGER, dateAdded INTEGER, guid TEXT);
            INSERT INTO moz_places VALUES (10, 'https://a.example/'), (11, 'https://b.example/');
            INSERT INTO moz_bookmarks VALUES (1, 0, 2, '', NULL, 0, NULL, 'root________'),
                (2, 1, 2, 'menu', NULL, 0, NULL, 'menu________'), (4, 1, 2, 'tags', NULL, 1, NULL, 'tags________'),
                (7, 20, 2, 'Старая', NULL, 1, NULL, 'a'), (8, 7, 1, 'A', 10, 0, NULL, 'b'),
                (9, 20, 1, 'B', 11, 0, NULL, 'c'), (20, 30, 2, 'Новая', NULL, 0, NULL, 'd'),
                (30, 2, 2, 'Новейшая', NULL, 0, NULL, 'e'), (31, 4, 2, 'метка', NULL, 0, NULL, 'f'),
                (32, 31, 1, NULL, 10, 0, NULL, 'g');").unwrap();
        let c = mem();
        let res = import_firefox(&c, p.to_str().unwrap(), "Firefox");
        let _ = std::fs::remove_file(&p);
        assert_eq!(paths(&c), vec![" | Firefox | папка", "Firefox | menu | папка", "Firefox/menu | Новейшая | папка",
            "Firefox/menu/Новейшая | Новая | папка", "Firefox/menu/Новейшая/Новая | B | https://b.example/",
            "Firefox/menu/Новейшая/Новая | Старая | папка", "Firefox/menu/Новейшая/Новая/Старая | A | https://a.example/"]);
        assert_eq!(res.unwrap(), (2, 4));
    }

    /// Корзина источника не приходит и в число новых не входит: ни удалённая
    /// ссылка, ни папка с содержимым, ни остатки старых удалений.
    #[test]
    fn import_db_skips_source_trash() {
        let src = mem();
        let f = folder(&src, None, "Живая", 0);
        link(&src, Some(f), "a", "https://a.example/", 0);
        let gone = link(&src, None, "x", "https://x.example/", 1);
        let gone_f = folder(&src, None, "Удалённая", 2);
        let inner = link(&src, Some(gone_f), "y", "https://y.example/", 0);
        link(&src, Some(gone_f), "z", "https://z.example/", 1);   // содержимое осталось «живым»
        link(&src, Some(9999), "w", "https://w.example/", 0);     // родителя в базе нет
        src.execute("UPDATE nodes SET deleted = 1 WHERE id IN (?1, ?2, ?3)", params![gone, gone_f, inner]).unwrap();
        src.execute("UPDATE nodes SET deleted = NULL WHERE id = ?1", [f]).unwrap();
        let nodes = read_src_nodes(&src).unwrap();
        let dest = mem();
        let urls = collect_urls(&dest).unwrap();
        let a = analyze_import_db(&nodes, &urls, String::new());
        assert_eq!((a.total_bookmarks, a.new_count, a.total_folders), (1, 1, 1));
        assert_eq!(execute_import_from_nodes(&dest, &nodes, None, &urls).unwrap(), 1);
        assert_eq!(paths(&dest), vec![" | Живая | папка", "Живая | a | https://a.example/"]);
        // База старой версии, ещё без колонки корзины, открывается только на чтение.
        let old = Connection::open_in_memory().unwrap();
        old.execute_batch("CREATE TABLE nodes (id INTEGER PRIMARY KEY, parent INTEGER, kind TEXT, title TEXT, url TEXT,
            thumb TEXT, note TEXT, created TEXT, visited TEXT, sort_idx INTEGER, favicon TEXT);
            INSERT INTO nodes (id, kind, title, url) VALUES (1, 'bookmark', 'a', 'https://a.example/');").unwrap();
        assert_eq!(read_src_nodes(&old).unwrap().len(), 1);
    }

}
