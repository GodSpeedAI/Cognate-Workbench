// The composer's `/` commands. To add one, add one entry to SLASH_COMMANDS.

/** What a command can do to the application. */
export interface AppActions {
  readonly newSession: () => void;
  readonly pickModel: () => void;
  readonly goToFile: () => void;
  readonly searchFiles: () => void;
  readonly showTerminal: () => void;
  readonly showChanges: () => void;
}

export interface SlashCommand {
  readonly name: string;
  readonly description: string;
  /** Text left in the composer for the person to complete. */
  readonly insert?: string;
  /** Runs at once. `help` is the composer's own. */
  readonly run?: (app: AppActions, help: () => void) => void;
}

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { name: "plan", description: "Plan before changing anything (/plan off to leave)", insert: "/plan " },
  { name: "steer", description: "Add guidance to the running turn", insert: "/steer " },
  { name: "new", description: "Start a new session", run: (app) => app.newSession() },
  { name: "model", description: "Choose the model", run: (app) => app.pickModel() },
  { name: "files", description: "Go to a file", run: (app) => app.goToFile() },
  { name: "search", description: "Search in files", run: (app) => app.searchFiles() },
  { name: "terminal", description: "Show the terminal", run: (app) => app.showTerminal() },
  { name: "changes", description: "Show this session's file changes", run: (app) => app.showChanges() },
  { name: "help", description: "List commands and shortcuts", run: (_app, help) => help() },
];
