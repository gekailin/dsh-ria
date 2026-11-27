// SQLite persistence helpers for topics and topic_links tables.
// Centralizes all topic/link SQL so RiaStore and runtime stay free of inline SQL.

export function selectTopics(db) {
  const rows = db.prepare('SELECT id, title, project_key, tags, brief, archived_at, merged_into, created_at, updated_at FROM topics ORDER BY created_at, id').all()
  return rows.map(row => ({
    topicId: row.id,
    projectKey: row.project_key,
    title: row.title,
    brief: row.brief,
    tags: JSON.parse(row.tags || '[]'),
    archivedAt: row.archived_at,
    mergedInto: row.merged_into,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }))
}

export function selectTopicLinks(db) {
  const rows = db.prepare('SELECT topic_id, ticket_id, role, created_at FROM topic_links ORDER BY created_at, topic_id, ticket_id').all()
  return rows.map(row => ({ topicId: row.topic_id, ticketId: row.ticket_id, role: row.role, at: row.created_at }))
}

export function selectTopicTicketStatuses(db) {
  const rows = db.prepare(`SELECT l.topic_id, t.status FROM topic_links l
    LEFT JOIN tickets t ON t.id=l.ticket_id ORDER BY l.topic_id`).all()
  const map = new Map()
  for (const row of rows) {
    if (!map.has(row.topic_id)) map.set(row.topic_id, [])
    map.get(row.topic_id).push({ status: row.status || 'unknown' })
  }
  return map
}

export function insertTopic(db, topic) {
  db.prepare(`INSERT INTO topics(id,title,project_key,tags,brief,archived_at,merged_into,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
    topic.topicId, topic.title, topic.projectKey ?? null,
    JSON.stringify(topic.tags || []), topic.brief || '', null, null, topic.createdAt, topic.updatedAt,
  )
}

export function updateTopicRow(db, topic, at) {
  db.prepare('UPDATE topics SET title=?,project_key=?,tags=?,brief=?,updated_at=? WHERE id=?')
    .run(topic.title, topic.projectKey ?? null, JSON.stringify(topic.tags || []), topic.brief || '', at, topic.topicId)
}

export function upsertTopicLink(db, { topicId, ticketId, role, at }) {
  let demotedTopicId = null
  if (role === 'primary') {
    const before = db.prepare("SELECT topic_id FROM topic_links WHERE ticket_id=? AND role='primary' AND topic_id<>?").get(ticketId, topicId)
    if (before) demotedTopicId = before.topic_id
    db.prepare("UPDATE topic_links SET role='related' WHERE ticket_id=? AND topic_id<>? AND role='primary'").run(ticketId, topicId)
  }
  db.prepare(`INSERT INTO topic_links(topic_id,ticket_id,role,created_at) VALUES(?,?,?,?)
    ON CONFLICT(topic_id,ticket_id) DO UPDATE SET role=excluded.role`).run(topicId, ticketId, role, at)
  return { demotedTopicId }
}

export function deleteTopicLink(db, topicId, ticketId) {
  const result = db.prepare('DELETE FROM topic_links WHERE topic_id=? AND ticket_id=?').run(topicId, ticketId)
  return Number(result.changes) > 0
}

export function mergeTopicRows(db, sourceTopicId, targetTopicId, at) {
  const links = db.prepare('SELECT ticket_id,role,created_at FROM topic_links WHERE topic_id=?').all(sourceTopicId)
  const insert = db.prepare(`INSERT INTO topic_links(topic_id,ticket_id,role,created_at) VALUES(?,?,?,?)
    ON CONFLICT(topic_id,ticket_id) DO UPDATE SET role=excluded.role`)
  for (const link of links) insert.run(targetTopicId, link.ticket_id, link.role, link.created_at)
  db.prepare('DELETE FROM topic_links WHERE topic_id=?').run(sourceTopicId)
  db.prepare('UPDATE topics SET archived_at=?,merged_into=?,updated_at=? WHERE id=?').run(at, targetTopicId, at, sourceTopicId)
  db.prepare('UPDATE topics SET updated_at=? WHERE id=?').run(at, targetTopicId)
  return links
}

export function archiveTopicRow(db, topicId, at) {
  db.prepare('UPDATE topics SET archived_at=?,updated_at=? WHERE id=?').run(at, at, topicId)
}
