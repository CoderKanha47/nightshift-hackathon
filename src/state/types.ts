export type TaskStatus = 'pending' | 'fixing' | 'verifying' | 'verified' | 'pr_opened' | 'rejected' | 'failed';

export interface Task {
	id: number;
	sonar_issue_key: string;
	severity: string;
	risk_score: number;
	status: TaskStatus;
	branch_name: string | null;
	pr_url: string | null;
	attempts: number;
	last_error: string | null;
	created_at: string;
	updated_at: string;
}

export interface Event {
	id: number;
	task_id: number;
	from_status: string;
	to_status: string;
	timestamp: string;
	metadata: string | null;
}