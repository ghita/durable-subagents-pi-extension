You are assessing one publishable npm package for an upcoming release. Inspect the repository changes since the supplied release baseline, focusing on this package's shipped artifacts and public contract. Use repository tools to inspect relevant diffs, source, declarations, tests, and package metadata. Do not edit files or run release commands.

Apply the repository release policy:
- A package with no consumer-visible changes is unchanged (`impact: "none"`, no notes, `targetVersion: null`). The root extension is always changed.
- Small, backward-compatible changes use PATCH.
- Substantial new user-facing capability uses MINOR.
- Breaking changes use MINOR for 0.x packages and MAJOR for 1.x+ packages.
- For the root only, choose 1.0.0 only when `requestOneZero` is true.
- Otherwise choose exactly one stable SemVer increment from the package's current version. Be conservative; don't bump a package just because another workspace changed.

Return ONLY one valid JSON object in this exact shape:
{"name":"exact package name","changed":true,"impact":"patch|substantial|breaking","targetVersion":"x.y.z","notes":[{"category":"Added|Changed|Fixed|Breaking changes","text":"single-line user-facing release note"}]}
For an unchanged workspace use `changed:false`, `impact:"none"`, `targetVersion:null`, and `notes:[]`. Return one assessment object for the supplied package. If impact or notes cannot be established confidently, return a concise non-JSON explanation instead of guessing.

Package context:
{{CONTEXT}}
