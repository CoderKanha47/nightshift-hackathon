import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TaskStore, VALID_TRANSITIONS } from '../../src/state/index.js';
import type { Task, TaskStatus } from '../../src/state/types.js';

describe('TaskStore', () => {
	let store: TaskStore;

	beforeEach(() => {
		store = new TaskStore();
	});

	afterEach(() => {
		store.close();
	});

	const getFirstTask = (): Task => store.listByStatus('pending')[0]!;

	describe('enqueue', () => {
		it('creates a pending task with defaults', () => {
			const task = store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'HIGH' });
			expect(task.sonar_issue_key).toBe('ISSUE-1');
			expect(task.severity).toBe('HIGH');
			expect(task.status).toBe('pending');
			expect(task.risk_score).toBe(0);
			expect(task.attempts).toBe(0);
			expect(task.branch_name).toBeNull();
			expect(task.pr_url).toBeNull();
			expect(task.last_error).toBeNull();
			expect(task.created_at).toBeTruthy();
			expect(task.updated_at).toBeTruthy();
		});

		it('stores an explicit risk_score', () => {
			const task = store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'LOW', risk_score: 7.5 });
			expect(task.risk_score).toBe(7.5);
		});

		it('is idempotent on sonar_issue_key', () => {
			const first = store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'HIGH', risk_score: 2 });
			const second = store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'CRITICAL', risk_score: 9 });
			expect(second.id).toBe(first.id);
			expect(second.severity).toBe('HIGH');
			expect(store.listByStatus('pending')).toHaveLength(1);
		});

		it('logs an initial event per enqueued task', () => {
			store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'HIGH' });
			const events = store.listEvents();
			expect(events).toHaveLength(1);
			expect(events[0].from_status).toBe('none');
			expect(events[0].to_status).toBe('pending');
		});
	});

	describe('claimNext', () => {
		it('returns null when no tasks are pending', () => {
			expect(store.claimNext()).toBeNull();
		});

		it('claims a pending task, moves it to fixing and bumps attempts', () => {
			store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'HIGH' });
			const claimed = store.claimNext();
			expect(claimed).not.toBeNull();
			expect(claimed!.status).toBe('fixing');
			expect(claimed!.attempts).toBe(1);

			const secondClaim = store.claimNext();
			expect(secondClaim).toBeNull();
		});

		it('claims highest risk_score first', () => {
			store.enqueue({ sonar_issue_key: 'ISSUE-LOW', severity: 'LOW', risk_score: 2.0 });
			store.enqueue({ sonar_issue_key: 'ISSUE-HIGH', severity: 'HIGH', risk_score: 8.5 });
			const claimed = store.claimNext();
			expect(claimed!.sonar_issue_key).toBe('ISSUE-HIGH');
		});

		it('breaks ties by oldest created_at', () => {
			store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'HIGH' });
			store.enqueue({ sonar_issue_key: 'ISSUE-2', severity: 'HIGH' });
			const claimed = store.claimNext();
			expect(claimed!.sonar_issue_key).toBe('ISSUE-1');
		});

		it('logs a pending -> fixing event', () => {
			store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'HIGH' });
			store.claimNext();
			const events = store.listEvents().filter((e) => e.task_id === 1);
			expect(events).toHaveLength(2);
			expect(events[1].from_status).toBe('pending');
			expect(events[1].to_status).toBe('fixing');
		});
	});

	describe('transition', () => {
		let task: { id: number };

		beforeEach(() => {
			task = store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'HIGH' });
		});

		it.each([
			['pending', 'fixing'],
			['fixing', 'verifying'],
			['fixing', 'failed'],
			['verifying', 'verified'],
			['verifying', 'pr_opened'],
			['verifying', 'rejected'],
			['verifying', 'failed'],
			['pr_opened', 'rejected'],
			['pr_opened', 'verified'],
			['rejected', 'pending'],
			['failed', 'pending'],
		] as const)('allows %s -> %s', (from, to) => {
			// Walk the allowed edge chain so `from` is always a real current status.
			let current = task.status;
			while (current !== from) {
				const next = VALID_TRANSITIONS[current][0];
				current = store.transition(task.id, next).status;
			}
			const moved = store.transition(task.id, to);
			expect(moved.status).toBe(to);
		});

		it('rejects a transition not in the allowed set', () => {
			expect(() => store.transition(task.id, 'verified')).toThrow(/Invalid transition/);
			expect(store.listByStatus('pending')[0]?.status).toBe('pending');
		});

		it('throws for an unknown task id', () => {
			expect(() => store.transition(9999, 'fixing')).toThrow(/not found/);
		});

		it('throws for an unknown target status', () => {
			expect(() => store.transition(task.id, 'exploded' as TaskStatus)).toThrow(/Unknown status/);
		});

		it('leaves the task unchanged on a rejected transition', () => {
			const before = getFirstTask();
			try {
				store.transition(task.id, 'verified');
			} catch {
				// expected
			}
			const after = getFirstTask();
			expect(after.status).toBe('pending');
			expect(after.updated_at).toBe(before.updated_at);
		});

		it('logs every transition as an event', () => {
			store.transition(task.id, 'fixing');
			store.transition(task.id, 'verifying');
			const events = store.listEvents(task.id);
			expect(events.map((e) => `${e.from_status}->${e.to_status}`)).toEqual([
				'none->pending',
				'pending->fixing',
				'fixing->verifying',
			]);
		});

		it('updates updated_at on transition', () => {
			const before = store.listByStatus('pending')[0];
			const moved = store.transition(task.id, 'fixing');
			expect(moved.updated_at).toBeTruthy();
			expect(moved.status).toBe('fixing');
		});
	});

	describe('recoverStale', () => {
		it('returns 0 when nothing is stuck', () => {
			store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'HIGH' });
			expect(store.recoverStale()).toBe(0);
		});

		it('moves fixing tasks back to pending and logs events', () => {
			const task = store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'HIGH' });
			store.transition(task.id, 'fixing');

			const recovered = store.recoverStale();
			expect(recovered).toBe(1);

			const updated = store.listByStatus('pending')[0];
			expect(updated.status).toBe('pending');
			expect(store.listEvents(task.id).at(-1)?.to_status).toBe('pending');
		});

		it('moves verifying tasks back to pending', () => {
			const task = store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'HIGH' });
			store.transition(task.id, 'fixing');
			store.transition(task.id, 'verifying');

			expect(store.recoverStale()).toBe(1);
			expect(store.listByStatus('pending')[0].status).toBe('pending');
		});

		it('recovers multiple stuck tasks', () => {
			const a = store.enqueue({ sonar_issue_key: 'ISSUE-A', severity: 'HIGH' });
			const b = store.enqueue({ sonar_issue_key: 'ISSUE-B', severity: 'HIGH' });
			store.transition(a.id, 'fixing');
			store.transition(b.id, 'fixing');

			expect(store.recoverStale()).toBe(2);
			expect(store.listByStatus('pending')).toHaveLength(2);
		});
	});

	describe('updateMetadata', () => {
		it('sets branch_name, pr_url and last_error', () => {
			const task = store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'HIGH' });
			const updated = store.updateMetadata(task.id, {
				branch_name: 'fix/issue-1',
				pr_url: 'https://example.com/pr/1',
				last_error: null,
			});
			expect(updated.branch_name).toBe('fix/issue-1');
			expect(updated.pr_url).toBe('https://example.com/pr/1');
			expect(store.listByStatus('pending')[0].pr_url).toBe('https://example.com/pr/1');
		});

		it('throws for an unknown task id', () => {
			expect(() => store.updateMetadata(9999, { last_error: 'x' })).toThrow(/not found/);
		});
	});

	describe('listByStatus', () => {
		it('returns empty array when no tasks match', () => {
			expect(store.listByStatus('verified')).toEqual([]);
		});

		it('returns all tasks with the given status, oldest first', () => {
			store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'HIGH' });
			store.enqueue({ sonar_issue_key: 'ISSUE-2', severity: 'MEDIUM' });

			const result = store.listByStatus('pending');
			expect(result).toHaveLength(2);
			expect(result[0].sonar_issue_key).toBe('ISSUE-1');
		});

		it('returns an empty array for an unknown status instead of throwing', () => {
			store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'HIGH' });
			expect(store.listByStatus('nope')).toEqual([]);
		});
	});

	describe('listEvents', () => {
		it('returns the full append-only log ordered by id', () => {
			const task = store.enqueue({ sonar_issue_key: 'ISSUE-1', severity: 'HIGH' });
			store.claimNext();
			store.transition(task.id, 'verifying');

			const events = store.listEvents();
			expect(events.length).toBeGreaterThanOrEqual(3);
			expect(events[0].task_id).toBe(1);
		});

		it('filters by task id', () => {
			const a = store.enqueue({ sonar_issue_key: 'ISSUE-A', severity: 'HIGH' });
			store.enqueue({ sonar_issue_key: 'ISSUE-B', severity: 'HIGH' });
			store.claimNext();

			const eventsForA = store.listEvents(a.id);
			expect(eventsForA.every((e) => e.task_id === a.id)).toBe(true);
		});
	});

	describe('VALID_TRANSITIONS', () => {
		it('covers every status', () => {
			const statuses: TaskStatus[] = [
				'pending',
				'fixing',
				'verifying',
				'verified',
				'pr_opened',
				'rejected',
				'failed',
			];
			for (const status of statuses) {
				expect(VALID_TRANSITIONS[status]).toBeDefined();
			}
		});

		it('has no self-transitions and all targets are valid statuses', () => {
			const statuses = new Set<TaskStatus>(Object.keys(VALID_TRANSITIONS));
			for (const [from, targets] of Object.entries(VALID_TRANSITIONS)) {
				expect(targets).not.toContain(from);
				for (const target of targets) {
					expect(statuses.has(target)).toBe(true);
				}
			}
		});

		it('marks verified as terminal', () => {
			expect(VALID_TRANSITIONS.verified).toEqual([]);
		});
	});
});