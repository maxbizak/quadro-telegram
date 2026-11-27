// What the part answers, apart from its start-up (part.ts imports these; tests read them without starting the part).

/** Its screen's methods (host.rpc.handle): only its own screen calls them — sign-in, access, journal, exports, the person's marks. */
export const SCREEN_METHODS = ['status', 'setKeys', 'useQuadroKeys', 'sendCode', 'signIn', 'password', 'qrStart', 'qrCancel', 'logout', 'chats', 'setAccess', 'setAllChats', 'access', 'journal', 'clearJournal', 'search', 'importPick', 'importState', 'importStart', 'importChunk', 'importEnd', 'exportsList', 'removeExport', 'works', 'worksList', 'worksMark', 'worksText'] as const;

/** The AI's tools (host.mcp.handle): manifest `mcp.tools[].handler` = `pc:<name>`. */
export const AI_TOOLS = ['chats', 'messages', 'search', 'file', 'worksNote', 'works', 'send', 'listen'] as const;
