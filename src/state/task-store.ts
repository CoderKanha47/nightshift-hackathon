import Database from 'better-sqlite3';
import type { Task, TaskStatus, Event } from './types.js';

const TASK_STATUSES: readonly TaskStatus[] = [
	'pending',
	'fixing',
	'verifying',
	'verified',
	'pr_opened',
	'rejected',
	'failed',
];

/**
 * Valid status transitions. Only these edges are allowed; any other move is rejected.
 */
export const VALID_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
	pending: ['fixing'],
	fixing: ['verifying', 'failed'],
	verifying: ['verified', 'pr_opened', 'rejected', 'failed'],
	pr_opened: ['rejected', 'verified'],
	rejected: ['pending'],
	verified: [],
	failed: ['pending'],
};

function isTaskStatus(value: string): value is TaskStatus {
	return (TASK_STATUSES as readonly string[]).includes(value);
}

export class TaskStore {
	private db: Database.Database;

	constructor(dbPath = ':memory:') {
		this.db = new Database(dbPath);
		this.db.pragma('journal_mode = WAL');
		this.initialize();
	}

	private initialize(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS tasks (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				sonar_issue_key TEXT NOT NULL UNIQUE,
				severity TEXT NOT NULL,
				risk_score REAL NOT NULL DEFAULT 0,
				status TEXT NOT NULL DEFAULT 'pending',
				branch_name TEXT,
				pr_url TEXT,
				attempts INTEGER NOT NULL DEFAULT 0,
				last_error TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
				from_status TEXT NOT NULL DEFAULT 'none',
				to_status TEXT NOT NULL,
				timestamp TEXT NOT NULL,
				metadata TEXT
			);

			CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
			CREATE INDEX IF NOT EXISTS idx_events_task_id ON events(task_id);
		`);
	}

	private rowToTask(row: Record<string, unknown> | undefined): Task | null {
		if (!row) return null;
		return {
			id: row.id as number,
			sonar_issue_key: row.sonar_issue_key as string,
			severity: row.severity as string,
			risk_score: row.risk_score as number,
			status: row.status as TaskStatus,
			branch_name: (row.branch_name as string | null) ?? null,
			pr_url: (row.pr_url as string | null) ?? null,
			attempts: row.attempts as number,
			last_error: (row.last_error as string | null) ?? null,
			created_at: row.created_at as string,
			updated_at: row.updated_at as string,
		};
	}

	private getTaskById(id: number): Task | null {
		const stmt = this.db.prepare('SELECT * FROM tasks WHERE id = ?');
		return this.rowToTask(stmt.get(id) as Record<string, unknown> | undefined);
	}

	private getTaskBySonarKey(key: string): Task | null {
		const stmt = this.db.prepare('SELECT * FROM tasks WHERE sonar_issue_key = ?');
		return this.rowToTask(stmt.get(key) as Record<string, unknown> | undefined);
	}

	private logEvent(
		taskId: number,
		fromStatus: string,
		toStatus: TaskStatus,
		metadata: Record<string, unknown> = {}
	): void {
		const stmt = this.db.prepare(
			'INSERT INTO events (task_id, from_status, to_status, timestamp, metadata) VALUES (?, ?, ?, datetime(), ?)'
		);
		stmt.run(taskId, fromStatus, toStatus, JSON.stringify(metadata));
	}

	/**
	 * Enqueue a task. Idempotent on sonar_issue_key: an existing key returns the existing task unchanged.
	 */
	enqueue(params: { sonar_issue_key: string; severity: string; risk_score?: number }): Task {
		const insert = this.db.transaction((): Task => {
			const existing = this.getTaskBySonarKey(params.sonar_issue_key);
			if (existing) return existing;

			const stmt = this.db.prepare(
				`INSERT INTO tasks (sonar_issue_key, severity, risk_score, status, created_at, updated_at)
				 VALUES (?, ?, ?, 'pending', datetime(), datetime())`
			);
			stmt.run(params.sonar_issue_key, params.severity, params.risk_score ?? 0);

			this.logEvent(this.lastInsertId(), 'none', 'pending');
			return this.getTaskBySonarKey(params.sonar_issue_key)!;
		});

		return insert();
	}

	/**
	 * Claim the next task for processing: highest risk_score first, then oldest. Moves it to 'fixing' and bumps attempts. Atomic.
	 */
	claimNext(): Task | null {
		const claim = this.db.transaction((): Task | null => {
			const row = this.db
				.prepare(
					`SELECT id FROM tasks WHERE status = 'pending' ORDER BY risk_score DESC, created_at ASC LIMIT 1`
				)
				.get() as { id: number } | undefined;
			if (!row) return null;

			this.db
				.prepare(`UPDATE tasks SET status = 'fixing', attempts = attempts + 1, updated_at = datetime() WHERE id = ?`)
				.run(row.id);
			this.logEvent(row.id, 'pending', 'fixing');
			return this.getTaskById(row.id)!;
		});

		return claim();
	}

	/**
	 * Transition a task to a new status. Only valid transitions are allowed; applied atomically and logged as an event.
	 */
	transition(taskId: number, newStatus: string): Task {
		const apply = this.db.transaction((): Task => {
			const task = this.getTaskById(taskId);
			if (!task) throw new Error(`Task ${taskId} not found`);

			if (!isTaskStatus(newStatus)) {
				throw new Error(`Unknown status '${newStatus}' for task ${taskId}`);
			}

			const currentStatus = task.status;
			const allowed = VALID_TRANSITIONS[currentStatus];
			if (!allowed.includes(newStatus)) {
				throw new Error(
					`Invalid transition from '${currentStatus}' to '${newStatus}' (task ${taskId}). Allowed: ${allowed.join(', ') || '(none)'}`
				);
			}

			this.db
				.prepare('UPDATE tasks SET status = ?, updated_at = datetime() WHERE id = ?')
				.run(newStatus, taskId);
			this.logEvent(taskId, currentStatus, newStatus);
			return this.getTaskById(taskId)!;
		});

		return apply();
	}

	/**
	 * Record branch/PR metadata and the last error on a task without changing its status.
	 */
	updateMetadata(
		taskId: number,
		updates: { branch_name?: string | null; pr_url?: string | null; last_error?: string | null }
	): Task {
		const apply = this.db.transaction((): Task => {
			const task = this.getTaskById(taskId);
			if (!task) throw new Error(`Task ${taskId} not found`);

			this.db
				.prepare(`UPDATE tasks SET branch_name = ?, pr_url = ?, last_error = ?, updated_at = datetime() WHERE id = ?`)
				.run(
					updates.branch_name !== undefined ? updates.branch_name : task.branch_name,
					updates.pr_url !== undefined ? updates.pr_url : task.pr_url,
					updates.last_error !== undefined ? updates.last_error : task.last_error,
					taskId
				);
			return this.getTaskById(taskId)!;
		});

		return apply();
	}

	/**
	 * Recover stale tasks: anything stuck in 'fixing' or 'verifying' goes back to 'pending'. Returns the number recovered.
	 */
	recoverStale(): number {
		const recover = this.db.transaction((): number => {
			const rows = this.db
				.prepare(`SELECT id, status FROM tasks WHERE status IN ('fixing', 'verifying')`)
				.all() as Array<{ id: number; status: string }>;

			if (rows.length === 0) return 0;

			this.db
				.prepare(`UPDATE tasks SET status = 'pending', updated_at = datetime() WHERE status IN ('fixing', 'verifying')`)
				.run();

			for (const row of rows) {
				this.logEvent(row.id, row.status, 'pending');
			}
			return rows.length;
		});

		return recover();
	}

	/**
	 * List all tasks with a given status, oldest first.
	 */
	listByStatus(status: string): Task[] {
		if (!isTaskStatus(status)) return [];
		const stmt = this.db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY created_at ASC, id ASC');
		return (stmt.all(status) as Record<string, unknown>[]).map((row) => this.rowToTask(row)!);
	}

	/**
	 * List the append-only event log, optionally filtered by task.
	 */
	listEvents(taskId?: number): Event[] {
		if (taskId !== undefined) {
			const stmt = this.db.prepare('SELECT * FROM events WHERE task_id = ? ORDER BY id ASC');
			return stmt.all(taskId) as Event[];
		}
		const stmt = this.db.prepare('SELECT * FROM events ORDER BY id ASC');
		return stmt.all() as Event[];
	}

	private lastInsertId(): number {
		return Number(this.db.prepare('SELECT last_insert_rowid() AS id').get()?.['id']);
	}

	close(): void {
		this.db.close();
	}
}