export const topics = [
  { id: "all", label: "All topics", terms: [] },
  {
    id: "architecture",
    label: "Architecture",
    terms: ["approach", "architecture", "design", "component", "module", "data flow", "interface"],
  },
  {
    id: "steps",
    label: "Steps",
    terms: ["step", "phase", "implement", "implementation", "migration", "first", "then"],
  },
  {
    id: "files",
    label: "Files",
    terms: ["file", "path", "directory", "src/", "apps/", "packages/"],
  },
  {
    id: "risks",
    label: "Risks",
    terms: ["risk", "trade-off", "tradeoff", "caveat", "concern", "failure"],
  },
  { id: "assumptions", label: "Assumptions", terms: ["assum", "prerequisite", "depend on"] },
  {
    id: "testing",
    label: "Testing",
    terms: ["test", "verify", "verification", "validation", "assert", "fixture"],
  },
] as const;
