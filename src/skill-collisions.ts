interface SkillLoadDiagnostic {
	type: string;
	collision?: {
		resourceType: string;
		name: string;
		winnerPath: string;
		loserPath: string;
	};
}

/** Describe skill-name collisions, including which file wins and which is shadowed. */
export function formatSkillCollisionWarnings(diagnostics: ReadonlyArray<SkillLoadDiagnostic>): Array<string> {
	return diagnostics.flatMap(({ type, collision }) => {
		if (type !== "collision" || collision?.resourceType !== "skill") {return [];}

		return [`Skill "${collision.name}" is defined at multiple paths; using "${collision.winnerPath}" and ignoring "${collision.loserPath}".`];
	});
}
