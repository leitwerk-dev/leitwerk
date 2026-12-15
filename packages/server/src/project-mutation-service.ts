import type { ProcessProject } from "@leitwerk-dev/domain";
import type { DurableWsFrameInput } from "@leitwerk-dev/protocol";
import type {
	CreateProcessProjectInput,
	RepositoryBundle,
	UpdateProcessProjectInput,
} from "./db/repositories.js";
import { createNotifications } from "./post-commit.js";
import type { Broadcaster } from "./ws/broadcast.js";

/** @internal */
export interface ProjectMutationService {
	/** @internal */
	create(input: CreateProcessProjectInput): ProcessProject;
	/** @internal */
	update(id: string, input: UpdateProcessProjectInput): ProcessProject | null;
	/** @internal */
	getById(id: string): ProcessProject | null;
	/** @internal */
	getByInstanceAndKey(instanceId: string, key: string): ProcessProject | null;
	/** @internal */
	listByInstance(instanceId: string): ProcessProject[];
}

/** @internal */
export interface ProjectMutationServiceDeps
	extends Pick<RepositoryBundle, "projects" | "transaction"> {
	/** @internal */
	broadcaster: Broadcaster;
	/** @internal */
	onProjectMutated?: (project: ProcessProject) => void;
}

/** @internal */
export function projectUpdatedFrame(project: ProcessProject): DurableWsFrameInput {
	return {
		type: "project.updated",
		payload: {
			projectId: project.key,
			project: {
				key: project.key,
				repoLocator: project.repoLocator,
				repoLocatorKind: project.repoLocatorKind,
				branch: project.workBranch ?? project.baseBranch,
				baseBranch: project.baseBranch,
				workBranch: project.workBranch,
				externalId: project.externalId,
				externalUrl: project.externalUrl,
				pipelineStatus: project.pipelineStatus,
			},
		},
		instanceId: project.instanceId,
	};
}

/** @internal */
export function createProjectMutationService(
	deps: ProjectMutationServiceDeps,
): ProjectMutationService {
	function notify(project: ProcessProject) {
		void createNotifications(deps.broadcaster).broadcast(projectUpdatedFrame(project));
		deps.onProjectMutated?.(project);
	}

	return {
		create(input) {
			const project = deps.transaction(({ projects }) => projects.create(input));
			notify(project);
			return project;
		},

		update(id, input) {
			const project = deps.transaction(({ projects }) => projects.update(id, input));
			if (project) notify(project);
			return project;
		},

		getById(id) {
			return deps.projects.getById(id);
		},

		getByInstanceAndKey(instanceId, key) {
			return deps.projects.getByInstanceAndKey(instanceId, key);
		},

		listByInstance(instanceId) {
			return deps.projects.listByInstance(instanceId);
		},
	};
}
