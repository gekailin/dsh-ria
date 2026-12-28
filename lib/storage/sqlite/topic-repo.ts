import { RiaInvariantError, assertInvariant } from '../rules.ts'
import type { Topic } from '../types.ts'
import type { SqliteDatabase } from './db.ts'

interface TopicRow {
  topic_id: string
  title: string
  created_at: number
  updated_at: number
}

function decode(row: TopicRow): Topic {
  return {
    topicId: row.topic_id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export class TopicRepo {
  private readonly db: SqliteDatabase

  constructor(db: SqliteDatabase) {
    this.db = db
  }

  get(topicId: string): Topic | null {
    const row = this.db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(topicId) as unknown as TopicRow | undefined
    return row ? decode(row) : null
  }

  require(topicId: string): Topic {
    const topic = this.get(topicId)
    if (!topic) throw new RiaInvariantError(`topic ${topicId} not found`)
    return topic
  }

  list(): Topic[] {
    const rows = this.db.prepare('SELECT * FROM topics ORDER BY created_at ASC, rowid ASC').all() as unknown as TopicRow[]
    return rows.map(decode)
  }

  insert(topic: Topic): void {
    assertInvariant(topic.title.trim().length > 0, `topic ${topic.topicId}: title must not be empty`)
    this.db.prepare(`
      INSERT INTO topics (topic_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)
    `).run(topic.topicId, topic.title, topic.createdAt, topic.updatedAt)
  }

  updateTitle(topicId: string, title: string, at: number): Topic {
    assertInvariant(title.trim().length > 0, `topic ${topicId}: title must not be empty`)
    const result = this.db.prepare('UPDATE topics SET title = ?, updated_at = ? WHERE topic_id = ?').run(title, at, topicId)
    if (Number(result.changes) !== 1) throw new RiaInvariantError(`topic ${topicId} not found`)
    return this.require(topicId)
  }
}
