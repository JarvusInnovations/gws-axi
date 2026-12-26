import { checkFlags, type FlagSpec } from "../util/flags.js";
import { AxiError } from "axi-sdk-js";
import { resolveAccount, withAccountSource } from "../google/account.js";
import { sheetsClient } from "../google/client.js";
import { docsCommentsCommand } from "./docs/comments.js";
import {
  COMMENT_REPLY_FLAGS,
  COMMENT_RESOLVE_FLAGS,
  COMMENT_WRITE_LABELS,
  commentAddCommand,
  commentAddFlags,
  commentAddHelp,
  commentReplyCommand,
  commentReplyHelp,
  commentResolveCommand,
  commentResolveHelp,
} from "./docs/comment-write.js";
import {
  TAB_REQUIRED_CONTEXT,
  type TabRequiredContext,
  fetchRow1,
  renderTabs,
} from "./sheets/shared.js";
import { ADD_TAB_FLAGS, ADD_TAB_HELP, sheetsAddTabCommand } from "./sheets/add-tab.js";
import { CELL_FLAGS, CELL_HELP, sheetsCellCommand } from "./sheets/cell.js";
import { CREATE_FLAGS, CREATE_HELP, sheetsCreateCommand } from "./sheets/create.js";
import { NOTE_FLAGS, NOTE_HELP, sheetsNoteCommand } from "./sheets/note.js";
import {
  DELETE_COLS_HELP,
  DELETE_DIM_FLAGS,
  DELETE_ROWS_HELP,
  INSERT_COLS_HELP,
  INSERT_DIM_FLAGS,
  INSERT_ROWS_HELP,
  sheetsDeleteColsCommand,
  sheetsDeleteRowsCommand,
  sheetsInsertColsCommand,
  sheetsInsertRowsCommand,
} from "./sheets/dimensions.js";
import { CHARTS_FLAGS, CHARTS_HELP, sheetsChartsCommand } from "./sheets/charts.js";
import {
  CHART_ADD_FLAGS,
  CHART_ADD_HELP,
  CHART_MOVE_FLAGS,
  CHART_MOVE_HELP,
  CHART_REMOVE_FLAGS,
  CHART_REMOVE_HELP,
  CHART_UPDATE_FLAGS,
  CHART_UPDATE_HELP,
  sheetsChartAddCommand,
  sheetsChartMoveCommand,
  sheetsChartRemoveCommand,
  sheetsChartUpdateCommand,
} from "./sheets/chart-write.js";
import { QUERY_FLAGS, QUERY_HELP, sheetsQueryCommand } from "./sheets/query.js";
import { READ_FLAGS, READ_HELP, sheetsReadCommand } from "./sheets/read.js";
import {
  TABS_DELETE_FLAGS,
  TABS_DELETE_HELP,
  TABS_FLAGS,
  TABS_HELP,
  TABS_UPDATE_FLAGS,
  TABS_UPDATE_HELP,
  sheetsTabsCommand,
  sheetsTabsDeleteCommand,
  sheetsTabsUpdateCommand,
} from "./sheets/tabs.js";
import {
  APPEND_FLAGS,
  APPEND_HELP,
  CLEAR_FLAGS,
  CLEAR_HELP,
  UPDATE_FLAGS,
  UPDATE_HELP,
  sheetsAppendCommand,
  sheetsClearCommand,
  sheetsUpdateCommand,
} from "./sheets/write.js";
import { notImplemented, renderAlternatives, withInstead } from "./stub-signposts.js";

// Google Sheets comments are Drive comments — the exact same file-agnostic API
// `docs comments` uses. Alias the handler (cf. `docs revisions` → `drive
// revisions`) and give it a Sheets-worded help block.
const COMMENTS_HELP = `usage: gws-axi sheets comments <spreadsheetId> [--include-resolved] [flags]
args[1]:
  <spreadsheetId>      The spreadsheet ID (the portion of the URL after /d/)
flags[4]:
  --include-resolved   Include resolved comment threads (hidden by default)
  --full               Don't truncate comment/reply bodies (default cap: 500 chars)
  --limit <n>          Max comments to return (default: 50)
  --account <email>    Account override when 2+ are configured
examples:
  gws-axi sheets comments 1AbC...
output:
  A \`comments[N]{id,author,created,resolved,quoted_content,body,reply_count}\`
  table plus a \`replies[N]{comment,author,created,body}\` block.
notes:
  Sheets comments are Drive comments (file-type-agnostic); this is the same
  data as \`gws-axi docs comments\`. Cell *notes* are distinct — those come
  back in the notes[] block of \`gws-axi sheets read\` and are set with
  \`gws-axi sheets note\`. Answer a thread with \`gws-axi sheets comment-reply\`,
  close it with \`comment-resolve\`, start one with \`comment-add\`.
`;

interface SheetsSubcommand {
  /** Flags this subcommand takes — or "self" when its own parser validates them. */
  flags?: FlagSpec | "self";
  name: string;
  mutation: boolean;
  help: string;
  handler?: (account: string, args: string[]) => Promise<string>;
  instead?: string[];
}

const sheetsCommentsCommand = (account: string, args: string[]): Promise<string> =>
  docsCommentsCommand(account, args, {
    resource: "spreadsheet",
    notFoundCode: "SPREADSHEET_NOT_FOUND",
  });

export const SUBCOMMANDS: SheetsSubcommand[] = [
  { name: "read", mutation: false, flags: READ_FLAGS, help: READ_HELP, handler: sheetsReadCommand },
  {
    name: "query",
    mutation: false,
    flags: QUERY_FLAGS,
    help: QUERY_HELP,
    handler: sheetsQueryCommand,
  },
  {
    name: "comments",
    mutation: false,
    flags: { value: ["--limit"], boolean: ["--include-resolved", "--full"] },
    help: COMMENTS_HELP,
    handler: sheetsCommentsCommand,
  },
  // Comment writes, aliasing the `docs` handlers (specs/commands/docs-comments-write.md).
  {
    name: "comment-add",
    mutation: true,
    flags: commentAddFlags("sheets"),
    help: commentAddHelp("sheets"),
    handler: commentAddCommand({ service: "sheets", labels: COMMENT_WRITE_LABELS.sheets }),
  },
  {
    name: "comment-reply",
    mutation: true,
    flags: COMMENT_REPLY_FLAGS,
    help: commentReplyHelp("sheets"),
    handler: commentReplyCommand({ service: "sheets", labels: COMMENT_WRITE_LABELS.sheets }),
  },
  {
    name: "comment-resolve",
    mutation: true,
    flags: COMMENT_RESOLVE_FLAGS,
    help: commentResolveHelp("sheets"),
    handler: commentResolveCommand({ service: "sheets", labels: COMMENT_WRITE_LABELS.sheets }),
  },
  { name: "cell", mutation: false, flags: CELL_FLAGS, help: CELL_HELP, handler: sheetsCellCommand },
  {
    name: "update",
    mutation: true,
    flags: UPDATE_FLAGS,
    help: UPDATE_HELP,
    handler: sheetsUpdateCommand,
  },
  {
    name: "append",
    mutation: true,
    flags: APPEND_FLAGS,
    help: APPEND_HELP,
    handler: sheetsAppendCommand,
  },
  {
    name: "clear",
    mutation: true,
    flags: CLEAR_FLAGS,
    help: CLEAR_HELP,
    handler: sheetsClearCommand,
  },
  {
    name: "create",
    mutation: true,
    flags: CREATE_FLAGS,
    help: CREATE_HELP,
    handler: sheetsCreateCommand,
  },
  {
    name: "add-tab",
    mutation: true,
    flags: ADD_TAB_FLAGS,
    help: ADD_TAB_HELP,
    handler: sheetsAddTabCommand,
  },
  {
    name: "note",
    mutation: true,
    flags: NOTE_FLAGS,
    help: NOTE_HELP,
    handler: sheetsNoteCommand,
  },
  // Two-word subcommands (as in `docs`): the dispatcher tries `tabs update`
  // before `tabs`, so write protection applies to exactly the tab writes.
  { name: "tabs", mutation: false, flags: TABS_FLAGS, help: TABS_HELP, handler: sheetsTabsCommand },
  {
    name: "tabs update",
    mutation: true,
    flags: TABS_UPDATE_FLAGS,
    help: TABS_UPDATE_HELP,
    handler: sheetsTabsUpdateCommand,
  },
  {
    name: "tabs delete",
    mutation: true,
    flags: TABS_DELETE_FLAGS,
    help: TABS_DELETE_HELP,
    handler: sheetsTabsDeleteCommand,
  },
  // Charts: the read (specs/commands/sheets-charts.md) and the writes
  // (specs/commands/sheets-charts-write.md).
  {
    name: "charts",
    mutation: false,
    flags: CHARTS_FLAGS,
    help: CHARTS_HELP,
    handler: sheetsChartsCommand,
  },
  {
    name: "chart-add",
    mutation: true,
    flags: CHART_ADD_FLAGS,
    help: CHART_ADD_HELP,
    handler: sheetsChartAddCommand,
  },
  {
    name: "chart-update",
    mutation: true,
    flags: CHART_UPDATE_FLAGS,
    help: CHART_UPDATE_HELP,
    handler: sheetsChartUpdateCommand,
  },
  {
    name: "chart-move",
    mutation: true,
    flags: CHART_MOVE_FLAGS,
    help: CHART_MOVE_HELP,
    handler: sheetsChartMoveCommand,
  },
  {
    name: "chart-remove",
    mutation: true,
    flags: CHART_REMOVE_FLAGS,
    help: CHART_REMOVE_HELP,
    handler: sheetsChartRemoveCommand,
  },
  {
    name: "insert-rows",
    mutation: true,
    flags: INSERT_DIM_FLAGS,
    help: INSERT_ROWS_HELP,
    handler: sheetsInsertRowsCommand,
  },
  {
    name: "insert-cols",
    mutation: true,
    flags: INSERT_DIM_FLAGS,
    help: INSERT_COLS_HELP,
    handler: sheetsInsertColsCommand,
  },
  {
    name: "delete-rows",
    mutation: true,
    flags: DELETE_DIM_FLAGS,
    help: DELETE_ROWS_HELP,
    handler: sheetsDeleteRowsCommand,
  },
  {
    name: "delete-cols",
    mutation: true,
    flags: DELETE_DIM_FLAGS,
    help: DELETE_COLS_HELP,
    handler: sheetsDeleteColsCommand,
  },
];

const SUB_BY_NAME: Record<string, SheetsSubcommand> = Object.fromEntries(
  SUBCOMMANDS.map((s) => [s.name, s]),
);

function parseAccountFlag(args: string[]): {
  account: string | undefined;
  rest: string[];
} {
  const rest: string[] = [];
  let account: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--account" && args[i + 1]) {
      account = args[i + 1];
      i++;
      continue;
    }
    rest.push(arg);
  }
  return { account, rest };
}

const reads = SUBCOMMANDS.filter((s) => !s.mutation).map((s) => s.name);
const writes = SUBCOMMANDS.filter((s) => s.mutation).map((s) => s.name);

export const SHEETS_HELP = `usage: gws-axi sheets <subcommand> [args] [--account <email>] [flags]
reads[${reads.length}]:
  ${reads.join(", ")}
writes[${writes.length}]:
  ${writes.join(", ")}
notes:
  Writes require --account <email> when 2+ accounts are authenticated.
  Reads use the default account when --account is not provided.
  Writes put values into one tab and touch nothing else (formats, widths,
  validation, other tabs). Each reads back what Sheets made of the values and
  reports any formula errors it left in the tab.
  insert-rows/-cols and delete-rows/-cols are the exception: they shift the
  cells after them, and say where everything went in old-row terms.
  The chart writes (chart-add, chart-update, chart-move, chart-remove) touch
  charts only, never cells, and read each chart back after writing it.
${renderAlternatives(SUBCOMMANDS)}subcommand help:
  gws-axi sheets read --help       for spreadsheetId + tab/range handling
  gws-axi sheets query --help      for a SQL-like query over one tab (=QUERY's language)
  gws-axi sheets cell --help       for one cell: its formula and what it reads
  gws-axi sheets update --help     for writing a block, or single cells
  gws-axi sheets append --help     for adding rows (CSV, JSON, header-keyed)
  gws-axi sheets insert-rows --help  for making room mid-tab (and insert-cols,
                                   delete-rows, delete-cols to take rows out)
  gws-axi sheets comments --help   for review comments (Drive comments)
  gws-axi sheets comment-add --help  for a new file-level comment (comment-reply,
                                   comment-resolve to answer and close a thread)
  gws-axi sheets note --help       for setting or clearing one cell's note
  gws-axi sheets tabs --help       for listing, moving, renaming, hiding, freezing, deleting tabs
  gws-axi sheets charts --help     for the charts a spreadsheet has and the cells each reads
  gws-axi sheets chart-add --help  for adding a chart (chart-update, chart-move,
                                   chart-remove to change, move and delete one)
examples:
  gws-axi sheets read 1AbC...
  gws-axi sheets read 1AbC... --tab Costs --range A1:D50
  gws-axi sheets query 1AbC... "select A, sum(C) group by A" --tab Costs
  gws-axi sheets cell 1AbC... D2 --tab Costs
  gws-axi sheets update 1AbC... --tab Costs --range B2 costs.csv --account you@example.com
  gws-axi sheets append 1AbC... --tab Costs --content 'bolts,40' --account you@example.com
  gws-axi sheets insert-rows 1AbC... 3:5 --tab Costs --account you@example.com
  gws-axi sheets create --title "Q4 Tracker" costs.csv --header --account you@example.com
  gws-axi sheets comments 1AbC...
  gws-axi sheets tabs update 1AbC... Archive --first --freeze-rows 1 --account you@example.com
  gws-axi sheets charts 1AbC... --tab Costs
  gws-axi sheets chart-add 1AbC... --type column --domain 'Costs!A1:A7' --series 'Costs!B1:B7' --account you@example.com
`;

export async function sheetsCommand(args: string[]): Promise<string> {
  if (args.length === 0 || (args.length === 1 && args[0] === "--help")) {
    return SHEETS_HELP;
  }

  const twoWord = args.length > 1 ? `${args[0]} ${args[1]}` : undefined;
  const sub = twoWord && SUB_BY_NAME[twoWord] ? twoWord : args[0];
  const def = SUB_BY_NAME[sub];
  if (!def) {
    throw new AxiError(`Unknown sheets subcommand: ${sub}`, "VALIDATION_ERROR", [
      `Run \`gws-axi sheets --help\` to see available subcommands`,
    ]);
  }

  const rest = args.slice(sub === twoWord ? 2 : 1);
  if (rest.includes("--help")) {
    return def.handler ? def.help : withInstead(def.help, def.instead);
  }

  const { account: accountFlag, rest: remaining } = parseAccountFlag(rest);
  if (def.handler && def.flags && def.flags !== "self") {
    checkFlags(remaining, def.flags, `sheets ${sub}`);
  }
  const resolution = resolveAccount(accountFlag, {
    mutation: def.mutation,
    commandName: `sheets ${sub}`,
  });

  if (!def.handler) {
    throw notImplemented("sheets", sub, resolution.account, def.instead);
  }

  try {
    return withAccountSource(resolution, await def.handler(resolution.account, remaining));
  } catch (err) {
    throw await withRow1(err, resolution.account);
  }
}

/**
 * A TAB_REQUIRED error re-rendered with each tab's `row1`, so the agent picks a
 * tab knowing what each holds (specs/commands/sheets-write.md § Choosing the
 * tab). One fetch for all tabs; any failure returns the error unchanged.
 */
export async function withRow1(err: unknown, account: string): Promise<unknown> {
  if (!(err instanceof AxiError) || err.code !== "TAB_REQUIRED") return err;
  const ctx = (err as unknown as Record<symbol, TabRequiredContext | undefined>)[
    TAB_REQUIRED_CONTEXT
  ];
  if (!ctx) return err;
  try {
    const api = await sheetsClient(account);
    const got = await fetchRow1(api, ctx.meta.id, ctx.meta.tabs);
    if (!("row1" in got)) return err;
    return new AxiError(err.message, err.code, [renderTabs(ctx.meta.tabs, got.row1), ...ctx.rest]);
  } catch {
    return err;
  }
}
