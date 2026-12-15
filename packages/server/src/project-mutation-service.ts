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
	create(input: CreateProcessProjectInput): ProcessProject;
	update(id: string, input: UpdateProcessProjectInput): ProcessProject | null;
	getById(id: string): ProcessProject | null;
	getByInstanceAndKey(instanceId: string, key: string): ProcessProject | null;
	listByInstance(instanceId: string): ProcessProject[];
}

/** @internal */
export interface ProjectMutationServiceDeps
	extends Pick<RepositoryBundle, "projects" | "transaction"> {
	broadcaster: Broadcaster;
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
