import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { readSafeFile } from '../safe-file.js';
import { GoogleClient, GOOGLE_FILE_LIMIT, type GoogleApprovalHandler } from './google-client.js';
import { ToolUsageError } from './tool-errors.js';
import { isRecord, validateToolArgs } from './tool-schema.js';

const str = { type: 'string', minLength: 1 };
// Fields where an empty string is meaningful (clearing a value, an empty body or the first page).
const anyString = { type: 'string' };
const count = (max: number, fallback: number) => ({ type: 'integer', minimum: 1, maximum: max, default: fallback });
const account = { type: 'string', minLength: 1, description: 'Account email; omit to use the default account. Use google_accounts_list to list accounts.' };
const messageIds = { type: 'array', items: str, minItems: 1, maxItems: 100, uniqueItems: true };
const labelIds = { type: 'array', items: str, minItems: 1, maxItems: 100, uniqueItems: true };
const labelUpdateFields = {
  display_name: str,
  color_preset: str,
  message_list_visibility: { type: 'string', enum: ['SHOW', 'HIDE'] },
  label_list_visibility: { type: 'string', enum: ['LABEL_SHOW', 'LABEL_SHOW_IF_UNREAD', 'LABEL_HIDE'] },
};
const labelCreateFields = {
  ...labelUpdateFields,
  auto_create_parent_labels: { type: 'boolean' },
};
const filterCriteriaSchema = {
  type: 'object',
  properties: {
    from: str,
    to: str,
    subject: str,
    query: str,
    contain_words: { type: 'array', items: str, minItems: 1 },
    does_not_contain_words: { type: 'array', items: str, minItems: 1 },
    has_attachment: { type: 'boolean' },
    size: { type: 'integer', minimum: 1 },
    size_comparison: { type: 'string', enum: ['SMALLER', 'LARGER'] },
  },
  additionalProperties: false,
};
const filterActionSchema = {
  type: 'object',
  properties: {
    add_label_ids: labelIds,
    remove_label_ids: labelIds,
  },
  additionalProperties: false,
};
const recipients = { type: 'array', items: str, minItems: 1, maxItems: 100, uniqueItems: true, description: 'Email addresses without display names.' };
const replyToMessageId = { type: 'string', minLength: 1, description: 'Gmail message ID to reply to in the same thread. For replies, subject is usually Re: followed by the original subject.' };
const sheetValues = { type: 'array', items: { type: 'array', items: {} }, minItems: 1, description: '2D array of cell rows (e.g. [["Name", "Price"], ["Tea", 50]]).' };
const sheetRanges = { type: 'array', items: str, minItems: 1, maxItems: 100 };

const schemas: Record<string, { description: string; properties: Record<string, unknown>; required: string[] }> = {
  google_accounts_list: { description: 'List Google accounts, default status, connection status, gmail.modify and gmail.settings.basic permissions.', properties: {}, required: [] },
  gmail_trash: { description: 'Move messages to Trash, not permanent deletion. Gmail automatically permanently deletes them after 30 days. Omit account to use the default; use google_accounts_list to list accounts.', properties: { message_ids: messageIds, account }, required: ['message_ids'] },
  gmail_untrash: { description: 'Restore messages from Trash. Omit account to use the default; use google_accounts_list to list accounts.', properties: { message_ids: messageIds, account }, required: ['message_ids'] },
  gmail_update_labels: { description: 'Add or remove Gmail labels on up to 1000 messages in one batch. Omit account to use the default; use google_accounts_list to list accounts.', properties: { message_ids: { ...messageIds, maxItems: 1000 }, add_label_ids: labelIds, remove_label_ids: labelIds, account }, required: ['message_ids'] },
  gmail_list_labels: { description: 'List Gmail system and user labels. Omit account to use the default; use google_accounts_list to list accounts.', properties: { account }, required: [] },
  gmail_list_filters: { description: 'List Gmail filters. Omit account to use the default; use google_accounts_list to list accounts.', properties: { page_size: count(50, 20), page_token: anyString, account }, required: [] },
  gmail_create_label: { description: 'Create a Gmail label. Omit account to use the default; use google_accounts_list to list accounts.', properties: { ...labelCreateFields, account }, required: ['display_name'] },
  gmail_update_label: { description: 'Update a Gmail label. Omit account to use the default; use google_accounts_list to list accounts.', properties: { label_id: str, ...labelUpdateFields, account }, required: ['label_id'] },
  gmail_delete_label: { description: 'Delete a Gmail user label. Omit account to use the default; use google_accounts_list to list accounts.', properties: { label_id: str, account }, required: ['label_id'] },
  gmail_create_filter: { description: 'Create a Gmail filter. Omit account to use the default; use google_accounts_list to list accounts.', properties: { criteria: filterCriteriaSchema, filter_action: filterActionSchema, account }, required: ['criteria', 'filter_action'] },
  gmail_update_filter: { description: 'Replace a Gmail filter with updated criteria and action. Omit account to use the default; use google_accounts_list to list accounts.', properties: { filter_id: str, criteria: filterCriteriaSchema, filter_action: filterActionSchema, account }, required: ['filter_id', 'criteria', 'filter_action'] },
  gmail_delete_filter: { description: 'Delete a Gmail filter. Omit account to use the default; use google_accounts_list to list accounts.', properties: { filter_id: str, account }, required: ['filter_id'] },
  google_gmail_search: { description: 'Search Gmail threads and return message metadata. Omit account to use the default; use google_accounts_list to list accounts.', properties: { query: str, max_results: count(50, 10), page_token: anyString, account }, required: ['query'] },
  google_gmail_read: { description: 'Read a Gmail message (plain text when available) plus attachment metadata; attachments are not downloaded. Omit account to use the default; use google_accounts_list to list accounts.', properties: { message_id: str, account }, required: ['message_id'] },
  gmail_send: { description: 'Send an email to multiple recipients, automatically appending the account’s Gmail signature. account is required so sends never fall back to the default account; use google_accounts_list to list accounts.', properties: { to: recipients, cc: recipients, bcc: recipients, subject: anyString, body: anyString, account, reply_to_message_id: replyToMessageId }, required: ['account', 'to', 'subject', 'body'] },
  gmail_draft: { description: 'Create an unsent email draft for multiple recipients, automatically appending the account’s Gmail signature. account is required so drafts never fall back to the default account; use google_accounts_list to list accounts.', properties: { to: recipients, cc: recipients, bcc: recipients, subject: anyString, body: anyString, account, reply_to_message_id: replyToMessageId }, required: ['account', 'to', 'subject', 'body'] },
  google_calendar_list_events: { description: 'List calendar events; defaults to the primary calendar, start=now, and end=start+7 days. Timed values need timezone offsets.', properties: { calendar_id: str, start: str, end: str, max_results: count(250, 20), page_token: anyString }, required: [] },
  calendar_create: { description: 'Create a calendar event. Set all_day=true for YYYY-MM-DD dates; end is the day after the last included day. Timed values use RFC3339 with timezone offsets. Defaults to the primary calendar.', properties: { summary: str, start: str, end: str, all_day: { type: 'boolean' }, description: anyString, location: anyString, calendar_id: str, recurrence: { type: 'array', items: anyString }, time_zone: str }, required: ['summary', 'start', 'end'] },
  calendar_update: { description: 'Update supplied event fields only. Omit all_day to preserve the event type; setting it requires both start and end. All-day dates use YYYY-MM-DD with end one day after the last included day; timed values use RFC3339 with timezone offsets. Defaults to the primary calendar.', properties: { event_id: str, calendar_id: str, summary: str, start: str, end: str, all_day: { type: 'boolean' }, description: anyString, location: anyString, time_zone: str }, required: ['event_id'] },
  calendar_delete: { description: 'Delete a calendar event. Defaults to the primary calendar.', properties: { event_id: str, calendar_id: str }, required: ['event_id'] },
  tasks_lists: { description: "List the authenticated user's Google Tasks task lists (the lists themselves, not the tasks inside a list). Returns each list's name and ID.", properties: { max_results: count(100, 20) }, required: [] },
  tasks_list: { description: 'List tasks; defaults to @default and excludes completed tasks.', properties: { task_list_id: str, show_completed: { type: 'boolean', default: false }, max_results: count(100, 20), page_token: anyString }, required: [] },
  tasks_create: { description: 'Create a task in task_list_id (list IDs come from tasks_lists); defaults to @default.', properties: { title: str, notes: anyString, task_list_id: { ...str, description: 'Task list ID for create only (list IDs come from google_tasks_read action=lists); defaults to @default. Omit for update, complete and delete.' } }, required: ['title'] },
  tasks_update: { description: 'Update supplied task fields; empty notes clears notes.', properties: { task_id: str, title: str, notes: anyString }, required: ['task_id'] },
  tasks_complete: { description: 'Mark a task completed.', properties: { task_id: str }, required: ['task_id'] },
  tasks_delete: { description: 'Delete a task.', properties: { task_id: str }, required: ['task_id'] },
  google_drive_search: { description: 'Search Drive by filename substring, excluding trash.', properties: { query: str, max_results: count(100, 10), page_token: anyString }, required: ['query'] },
  google_drive_read: { description: 'Read a Drive file as text (Docs, Sheets, Slides, and text files).', properties: { file_id: str }, required: ['file_id'] },
  google_drive_upload: { description: 'Create a new Drive file; never overwrite. Provide content or file_path, not both. file_path must be inside the configured attachment directory; relative paths use that directory.', properties: { name: str, content: anyString, file_path: str, mime_type: str, folder_id: str }, required: ['name'] },
  google_docs_read: { description: 'Read a Google Doc by document_id, optionally including comments.', properties: { document_id: str, include_comments: { type: 'boolean', default: false } }, required: ['document_id'] },
  google_docs_update: { description: 'Apply Google Docs batchUpdate requests to a Google Doc.', properties: { document_id: str, requests: { type: 'array', items: { type: 'object', additionalProperties: true }, minItems: 1, description: 'Google Docs API batchUpdate request objects.' } }, required: ['document_id', 'requests'] },
  sheets_spreadsheet: { description: 'Read spreadsheet metadata and sheet list, optionally with grid data or ranges.', properties: { spreadsheet_id: str, ranges: sheetRanges, include_grid_data: { type: 'boolean', default: false }, include_comments: { type: 'boolean', default: false } }, required: ['spreadsheet_id'] },
  sheets_values: { description: 'Read cell values from a single A1 range in a Google Sheet.', properties: { spreadsheet_id: str, range: str }, required: ['spreadsheet_id', 'range'] },
  sheets_update: { description: 'Write cell values to an A1 range in a Google Sheet.', properties: { spreadsheet_id: str, range: str, values: sheetValues }, required: ['spreadsheet_id', 'range', 'values'] },
  sheets_append: { description: 'Append rows after a table in a Google Sheet A1 range.', properties: { spreadsheet_id: str, range: str, values: sheetValues }, required: ['spreadsheet_id', 'range', 'values'] },
  sheets_clear: { description: 'Clear cell values in one or more A1 ranges of a Google Sheet.', properties: { spreadsheet_id: str, ranges: sheetRanges }, required: ['spreadsheet_id', 'ranges'] },
};

const googleGroups: Record<string, Record<string, string>> = {
  google_gmail_manage: { send: 'gmail_send', create_draft: 'gmail_draft', trash: 'gmail_trash', untrash: 'gmail_untrash', update_labels: 'gmail_update_labels' },
  google_gmail_settings_read: { labels: 'gmail_list_labels', filters: 'gmail_list_filters' },
  google_gmail_settings_manage: { create_label: 'gmail_create_label', update_label: 'gmail_update_label', delete_label: 'gmail_delete_label', create_filter: 'gmail_create_filter', update_filter: 'gmail_update_filter', delete_filter: 'gmail_delete_filter' },
  google_calendar_manage: { create: 'calendar_create', update: 'calendar_update', delete: 'calendar_delete' },
  google_tasks_read: { lists: 'tasks_lists', list: 'tasks_list' },
  google_tasks_manage: { create: 'tasks_create', update: 'tasks_update', complete: 'tasks_complete', delete: 'tasks_delete' },
  google_sheets_read: { spreadsheet: 'sheets_spreadsheet', values: 'sheets_values' },
  google_sheets_manage: { update: 'sheets_update', append: 'sheets_append', clear: 'sheets_clear' },
};

const googleGroupDescriptions: Record<string, string> = {
  google_gmail_manage: `Manage Gmail messages.\nsend — Send an email to multiple recipients, automatically appending the account’s Gmail signature; required account, to, subject, body; optional cc, bcc, reply_to_message_id.\ncreate_draft — Create an unsent email draft for multiple recipients, automatically appending the account’s Gmail signature; required account, to, subject, body; optional cc, bcc, reply_to_message_id.\nFor replies, subject is usually Re: followed by the original subject.\ntrash — Move up to 100 messages to Trash, not permanent deletion; Gmail permanently deletes them after 30 days; required message_ids; optional account (defaults to default account).\nuntrash — Restore up to 100 messages from Trash; required message_ids; optional account (defaults to default account).\nupdate_labels — Add or remove labels on up to 1000 messages in one batch (e.g. remove INBOX to archive, remove UNREAD to mark read, or add custom label IDs); required message_ids; at least one of add_label_ids or remove_label_ids; optional account.`,
  google_gmail_settings_read: `Read Gmail labels and filters.\nlabels — List system and user labels; optional account.\nfilters — List Gmail filters; optional page_size, page_token, account.`,
  google_gmail_settings_manage: `Manage Gmail labels and filters.\ncreate_label — Create a label; required display_name; optional auto_create_parent_labels, color_preset, message_list_visibility (SHOW|HIDE), label_list_visibility (LABEL_SHOW|LABEL_SHOW_IF_UNREAD|LABEL_HIDE), account.\nupdate_label — Update a label; required label_id and at least one field to update; optional account.\ndelete_label — Delete a user label; required label_id; optional account.\ncreate_filter — Create a filter; required criteria and filter_action; optional account.\nupdate_filter — Replace an existing filter by creating the new one first and deleting the old one; required filter_id, criteria, filter_action; optional account.\ndelete_filter — Delete a filter; required filter_id; optional account.`,
  google_calendar_manage: `Create, update or delete calendar events.\ncreate — Create an event; required summary, start, end; all_day uses YYYY-MM-DD with exclusive end, timed values need RFC3339 offsets; optional recurrence as RFC 5545 lines (e.g. RRULE:FREQ=YEARLY), timed recurring events also need time_zone (IANA); defaults to primary calendar.\nupdate — Update supplied event fields only; required event_id; omit all_day to preserve type, setting it requires start and end; defaults to primary calendar.\ndelete — Delete an event; required event_id; defaults to primary calendar.`,
  google_tasks_read: `Read Google Tasks lists and tasks.\nlists — List task lists, not their tasks; returns names and IDs.\nlist — List tasks; defaults to @default and excludes completed tasks; optional task_list_id, show_completed, max_results, page_token.`,
  google_tasks_manage: `Manage Google Tasks.\ncreate — Create a task; required title; optional notes and task_list_id (list IDs come from google_tasks_read action=lists); defaults to @default.\nupdate — Update supplied task fields; required task_id; optional title and notes (empty notes clears notes).\ncomplete — Mark a task completed; required task_id.\ndelete — Delete a task; required task_id.`,
  google_sheets_read: `Read Google Sheets metadata or cell values.\nspreadsheet — Get spreadsheet title, sheets and optional grid data; required spreadsheet_id; optional ranges, include_grid_data, include_comments.\nvalues — Read cell values in an A1 range; required spreadsheet_id, range.`,
  google_sheets_manage: `Modify Google Sheets cell values.\nupdate — Overwrite values in an A1 range; required spreadsheet_id, range, values.\nappend — Append rows after a table in an A1 range; required spreadsheet_id, range, values.\nclear — Clear cell values in one or more A1 ranges; required spreadsheet_id, ranges.`,
};

function mergedDefinition(name: string, actions: Record<string, string>) {
  const members = Object.values(actions).map(operation => schemas[operation]!);
  const properties = Object.assign({}, ...members.map(schema => schema.properties));
  return { type: 'function', name, description: googleGroupDescriptions[name]!, parameters: { type: 'object', properties: { action: { type: 'string', enum: Object.keys(actions) }, ...properties }, required: ['action'], additionalProperties: false } };
}
const groupedOperations = new Set(Object.values(googleGroups).flatMap(group => Object.values(group)));
export const googleDefinitions = [
  ...Object.entries(googleGroups).map(([name, actions]) => mergedDefinition(name, actions)),
  ...Object.entries(schemas).filter(([name]) => !groupedOperations.has(name)).map(([name, schema]) => ({ type: 'function', name, description: schema.description, parameters: { type: 'object', properties: schema.properties, required: schema.required, additionalProperties: false } })),
];

export type GoogleToolExecutionContext = {
  onApproval?: GoogleApprovalHandler;
  signal?: AbortSignal;
};

export type GoogleToolRuntime = {
  definitions: typeof googleDefinitions;
  available(): Promise<boolean>;
  execute(name: string, args: Record<string, unknown>, context?: GoogleToolExecutionContext): Promise<unknown>;
};

export function createGoogleToolRuntime(client: GoogleClient, attachmentDir?: string): GoogleToolRuntime {
  return {
    definitions: googleDefinitions,
    available: () => client.available(),
    execute: (name, args, context) => {
      if (!Object.hasOwn(googleGroups, name)) {
        if (groupedOperations.has(name)) throw new ToolUsageError('Unknown Google tool');
        return execute(client, name, args, attachmentDir, context);
      }
      const actions = googleGroups[name]!;
      if (typeof args.action !== 'string' || !Object.hasOwn(actions, args.action)) {
        throw new ToolUsageError(`Unknown or missing action. Valid actions: ${Object.keys(actions).join(', ')}`);
      }
      const { action, ...operationArgs } = args;
      return execute(client, actions[action as string]!, operationArgs, attachmentDir, context);
    },
  };
}

async function execute(
  c: GoogleClient,
  n: string,
  a: Record<string, unknown>,
  attachmentDir?: string,
  context?: GoogleToolExecutionContext,
): Promise<unknown> {
  const schema = schemas[n];
  if (!schema) throw new ToolUsageError('Unknown Google tool');
  a = validateToolArgs(schema.properties, schema.required, a);
  const s = (k: string, fallback?: string): string => a[k] === undefined ? fallback ?? '' : a[k] as string;
  const num = (k: string, fallback: number): number => a[k] === undefined ? fallback : a[k] as number;
  const callOpts = (account?: string) => ({
    ...(account !== undefined ? { account } : {}),
    onApproval: context?.onApproval,
    signal: context?.signal,
  });

  if (n === 'google_accounts_list') return { accounts: await c.accounts() };
  const gmailAccount = /^(google_)?gmail_/.test(n) ? await c.account(a.account as string | undefined) : undefined;

  if (n === 'gmail_trash' || n === 'gmail_untrash') {
    await c.requireModify(gmailAccount!);
    const tool = n === 'gmail_trash' ? 'trash_message' : 'untrash_message';
    const results: { id: string; ok: boolean; error?: string }[] = [];
    for (const id of a.message_ids as string[]) {
      try {
        await c.call('gmail', tool, { messageId: id }, callOpts(gmailAccount));
        results.push({ id, ok: true });
      } catch (error) {
        results.push({ id, ok: false, error: error instanceof Error ? error.message : 'Google MCP request failed' });
      }
    }
    return { results };
  }

  if (n === 'gmail_update_labels') {
    const ids = a.message_ids as string[];
    const add = a.add_label_ids as string[] | undefined;
    const remove = a.remove_label_ids as string[] | undefined;
    if (!add && !remove) throw new ToolUsageError('At least one of add_label_ids or remove_label_ids must be supplied');
    await c.requireModify(gmailAccount!);
    await c.gmailRest('POST', 'messages/batchModify', {
      account: gmailAccount,
      body: { ids, ...(add ? { addLabelIds: add } : {}), ...(remove ? { removeLabelIds: remove } : {}) },
      signal: context?.signal,
    });
    return { ok: true, count: ids.length };
  }

  if (n === 'gmail_list_labels') {
    const r = await c.call('gmail', 'list_labels', {}, callOpts(gmailAccount));
    return { labels: r.labels ?? [] };
  }

  if (n === 'gmail_list_filters') {
    const r = await c.call('gmail', 'list_filters', {
      pageSize: num('page_size', 20),
      ...(s('page_token') ? { pageToken: s('page_token') } : {}),
    }, callOpts(gmailAccount));
    return { filters: r.filters ?? [], next_page_token: r.nextPageToken ?? null };
  }

  if (n === 'gmail_create_label' || n === 'gmail_update_label') {
    await c.requireModify(gmailAccount!);
    const create = n === 'gmail_create_label';
    const params: Record<string, unknown> = create ? {} : { labelId: s('label_id') };
    const fieldMap: Record<string, string> = {
      display_name: 'displayName',
      auto_create_parent_labels: 'autoCreateParentLabels',
      color_preset: 'colorPreset',
      message_list_visibility: 'messageListVisibility',
      label_list_visibility: 'labelListVisibility',
    };
    let changed = 0;
    for (const [src, dest] of Object.entries(fieldMap)) {
      if (a[src] !== undefined) {
        params[dest] = a[src];
        changed++;
      }
    }
    if (!create && !changed) throw new ToolUsageError('At least one label field must be supplied');
    return c.call('gmail', create ? 'create_label' : 'update_label', params, callOpts(gmailAccount));
  }

  if (n === 'gmail_delete_label') {
    await c.requireModify(gmailAccount!);
    const labelId = s('label_id');
    await c.gmailRest('DELETE', `labels/${encodeURIComponent(labelId)}`, { account: gmailAccount, signal: context?.signal });
    return { ok: true, deleted_label_id: labelId };
  }

  if (n === 'gmail_create_filter' || n === 'gmail_update_filter') {
    await c.requireSettingsBasic(gmailAccount!);
    const { criteria, action } = buildFilterParams(a.criteria, a.filter_action);
    const created = await c.call('gmail', 'create_filter', { criteria, action }, callOpts(gmailAccount));
    if (n === 'gmail_create_filter') return created;
    const filterId = s('filter_id');
    try {
      await c.gmailRest('DELETE', `settings/filters/${encodeURIComponent(filterId)}`, { account: gmailAccount, signal: context?.signal });
    } catch (error) {
      const newId = isRecord(created) && typeof created.id === 'string'
        ? created.id
        : isRecord(created) && isRecord(created.filter) && typeof created.filter.id === 'string'
          ? created.filter.id
          : 'unknown';
      throw new Error(`Created new filter ${newId}, but failed to delete old filter ${filterId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { replaced_filter_id: filterId, filter: created };
  }

  if (n === 'gmail_delete_filter') {
    await c.requireSettingsBasic(gmailAccount!);
    const filterId = s('filter_id');
    await c.gmailRest('DELETE', `settings/filters/${encodeURIComponent(filterId)}`, { account: gmailAccount, signal: context?.signal });
    return { ok: true, deleted_filter_id: filterId };
  }

  if (n === 'google_gmail_search') {
    const query = s('query');
    const r = await c.call('gmail', 'search_threads', {
      query,
      pageSize: num('max_results', 10),
      ...(s('page_token') ? { pageToken: s('page_token') } : {}),
      ...(/\bin:(trash|anywhere)\b/i.test(query) ? { includeTrash: true } : {}),
      view: 'THREAD_VIEW_MINIMAL',
    }, callOpts(gmailAccount));
    return {
      threads: r.threads ?? [],
      next_page_token: r.nextPageToken ?? null,
      result_size_estimate: r.resultCountEstimate ?? null,
    };
  }

  if (n === 'google_gmail_read') {
    const r = await c.call('gmail', 'get_message', {
      messageId: s('message_id'),
      messageFormat: 'PLAIN_TEXT',
    }, callOpts(gmailAccount));
    return {
      id: r.id,
      thread_id: r.threadId,
      internal_date: r.internalDate,
      date: r.date,
      subject: r.subject,
      sender: r.sender,
      to: r.toRecipients ?? [],
      cc: r.ccRecipients ?? [],
      bcc: r.bccRecipients ?? [],
      labels: r.labelIds ?? [],
      body: r.plaintextBody ?? r.htmlBody ?? '',
      attachments: r.attachments ?? [],
      view_url: r.viewUrl,
    };
  }

  if (n === 'gmail_send' || n === 'gmail_draft') {
    const to = parseRecipients('to', a.to);
    const cc = parseRecipients('cc', a.cc);
    const bcc = parseRecipients('bcc', a.bcc);
    const subject = s('subject');
    if (/[\r\n\x00]/.test(subject)) throw new ToolUsageError('Subject cannot contain CR, LF or NUL');
    const tool = n === 'gmail_draft' ? 'create_draft' : 'send_message';
    return c.call('gmail', tool, {
      to,
      ...(cc.length ? { cc } : {}),
      ...(bcc.length ? { bcc } : {}),
      subject,
      body: s('body'),
      includeSignature: true,
      ...(a.reply_to_message_id !== undefined ? { replyToMessageId: s('reply_to_message_id') } : {}),
    }, callOpts(gmailAccount));
  }

  if (n === 'google_calendar_list_events') {
    const start = s('start', new Date().toISOString());
    timed(start);
    const end = s('end', new Date(Date.parse(start) + 7 * 864e5).toISOString());
    timeRange(start, end, false);
    const r = await c.call('calendar', 'list_events', {
      calendarId: s('calendar_id', 'primary'),
      startTime: start,
      endTime: end,
      pageSize: num('max_results', 20),
      ...(s('page_token') ? { pageToken: s('page_token') } : {}),
      orderBy: 'startTime',
    }, callOpts());
    return { items: r.events ?? [], next_page_token: r.nextPageToken ?? null };
  }

  if (n === 'calendar_create' || n === 'calendar_update') {
    const create = n === 'calendar_create';
    const calendarId = s('calendar_id', 'primary');
    const params: Record<string, unknown> = { calendarId };
    if (!create) params.eventId = s('event_id');
    for (const k of ['summary', 'description', 'location']) {
      if (a[k] !== undefined) params[k] = s(k);
    }
    const hasTime = a.start !== undefined || a.end !== undefined || a.all_day !== undefined;
    if (create || hasTime) {
      if (a.all_day !== undefined && (a.start === undefined || a.end === undefined)) {
        throw new ToolUsageError('Setting all_day requires both start and end');
      }
      const old = !create && a.all_day === undefined
        ? await c.call('calendar', 'get_event', { calendarId, eventId: s('event_id') }, callOpts())
        : undefined;
      const all = a.all_day === undefined ? Boolean(old?.start?.date) : a.all_day as boolean;
      const start = s('start', old?.start?.date ?? old?.start?.dateTime);
      const end = s('end', old?.end?.date ?? old?.end?.dateTime);
      timeRange(start, end, all);
      if (a.start !== undefined) params.startTime = start;
      if (a.end !== undefined) params.endTime = end;
      if (a.all_day !== undefined) params.allDay = all;
      else if (create && all) params.allDay = true;
    }
    if (create && a.recurrence !== undefined) {
      if ((a.recurrence as string[]).some(line => !/^(RRULE|EXRULE|RDATE|EXDATE)[:;]/.test(line))) {
        throw new ToolUsageError('recurrence must be RFC 5545 lines such as RRULE:FREQ=YEARLY');
      }
      params.recurrenceData = a.recurrence;
    }
    if (a.time_zone !== undefined) params.timeZone = s('time_zone');
    const fieldCount = Object.keys(params).filter(k => k !== 'calendarId' && k !== 'eventId').length;
    if (!fieldCount) throw new ToolUsageError('At least one event field must be supplied');
    return c.call('calendar', create ? 'create_event' : 'update_event', params, callOpts());
  }

  if (n === 'calendar_delete') {
    return c.call('calendar', 'delete_event', {
      calendarId: s('calendar_id', 'primary'),
      eventId: s('event_id'),
    }, callOpts());
  }

  if (n === 'tasks_lists') {
    const r = await c.call('tasks', 'list_task_lists', {
      pageSize: num('max_results', 20),
    }, callOpts());
    return {
      items: (r.taskLists ?? []).map((list: Record<string, unknown>) => ({ id: list.id, name: list.title })),
      has_more: Boolean(r.hasMoreItems),
    };
  }

  if (n === 'tasks_list') {
    const rawListId = s('task_list_id', '@default');
    const taskListId = rawListId === '@default' ? '~default' : rawListId;
    const r = await c.call('tasks', 'list_tasks', {
      filter: {
        taskListId,
        state: (a.show_completed as boolean | undefined) ? 'ALL' : 'UNCOMPLETED',
      },
      pageSize: num('max_results', 20),
      ...(s('page_token') ? { pageToken: s('page_token') } : {}),
    }, callOpts());
    return {
      items: (r.tasks ?? []).map(withoutTaskDue),
      next_page_token: r.nextPageToken ?? null,
    };
  }

  if (n === 'tasks_create' || n === 'tasks_update') {
    const create = n === 'tasks_create';
    const params: Record<string, unknown> = {};
    if (create) {
      const rawListId = s('task_list_id', '@default');
      if (rawListId !== '@default' && rawListId !== '~default') params.taskListId = rawListId;
    } else {
      params.taskId = s('task_id');
    }
    if (a.title !== undefined) params.title = s('title');
    if (a.notes !== undefined) params.description = s('notes');
    const changed = Object.keys(params).filter(k => k !== 'taskListId' && k !== 'taskId').length;
    if (!changed) throw new ToolUsageError('At least one task field must be supplied');
    return withoutTaskDue(await c.call('tasks', create ? 'create_task' : 'update_task', params, callOpts()));
  }

  if (n === 'tasks_complete') {
    return withoutTaskDue(await c.call('tasks', 'complete_task', { taskId: s('task_id') }, callOpts()));
  }

  if (n === 'tasks_delete') {
    return c.call('tasks', 'delete_task', { taskId: s('task_id') }, callOpts());
  }

  if (n === 'google_drive_search') {
    const escaped = s('query').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const r = await c.call('drive', 'search_files', {
      query: `title contains '${escaped}' and trashed = false`,
      pageSize: num('max_results', 10),
      ...(s('page_token') ? { pageToken: s('page_token') } : {}),
      excludeContentSnippets: true,
    }, callOpts());
    return { files: r.files ?? [], next_page_token: r.nextPageToken ?? null };
  }

  if (n === 'google_drive_read') {
    const r = await c.call('drive', 'read_file_content', { fileId: s('file_id') }, callOpts());
    return {
      title: r.title,
      view_url: r.viewUrl,
      content: r.fileContent ?? '',
    };
  }

  if (n === 'google_drive_upload') {
    if ((a.content !== undefined) === (a.file_path !== undefined)) {
      throw new ToolUsageError('Provide exactly one of content or file_path');
    }
    const bytes = a.file_path !== undefined ? await attachment(s('file_path'), attachmentDir) : Buffer.from(s('content'), 'utf8');
    if (bytes.length > GOOGLE_FILE_LIMIT) throw new Error('Upload exceeds the 10 MiB limit');
    const mime = s('mime_type', 'text/plain');
    if (!/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(mime)) {
      throw new ToolUsageError('mime_type must be a MIME type without parameters or newlines');
    }
    const isText = a.content !== undefined || mime.startsWith('text/') || mime === 'application/json';
    return c.call('drive', 'create_file', {
      title: s('name'),
      contentMimeType: mime,
      disableConversionToGoogleType: true,
      ...(a.folder_id !== undefined ? { parentId: s('folder_id') } : {}),
      ...(isText ? { textContent: bytes.toString('utf8') } : { base64Content: bytes.toString('base64') }),
    }, callOpts());
  }

  if (n === 'google_docs_read') {
    return c.call('docs', 'read_doc', {
      documentId: s('document_id'),
      ...(a.include_comments ? { commentsIncluded: true } : {}),
    }, callOpts());
  }

  if (n === 'google_docs_update') {
    return c.call('docs', 'update_doc', {
      documentId: s('document_id'),
      requests: a.requests,
    }, callOpts());
  }

  if (n === 'sheets_spreadsheet') {
    return c.call('sheets', 'get_spreadsheet', {
      spreadsheetId: s('spreadsheet_id'),
      ...(a.ranges !== undefined ? { ranges: a.ranges } : {}),
      ...(a.include_grid_data ? { includeGridData: true } : {}),
      ...(a.include_comments ? { commentsIncluded: true } : {}),
    }, callOpts());
  }

  if (n === 'sheets_values') {
    return c.call('sheets', 'get_values', {
      spreadsheetId: s('spreadsheet_id'),
      range: s('range'),
    }, callOpts());
  }

  if (n === 'sheets_update' || n === 'sheets_append') {
    const tool = n === 'sheets_update' ? 'update_values' : 'append_values';
    return c.call('sheets', tool, {
      spreadsheetId: s('spreadsheet_id'),
      range: s('range'),
      values: a.values,
    }, callOpts());
  }

  if (n === 'sheets_clear') {
    return c.call('sheets', 'batch_clear_values', {
      spreadsheetId: s('spreadsheet_id'),
      ranges: a.ranges,
    }, callOpts());
  }

  throw new ToolUsageError('Unknown Google tool');
}

// Todos do not use due dates; leave existing Google data unchanged and omit it from tool results.
function withoutTaskDue(task: unknown): Record<string, unknown> {
  if (!isRecord(task)) return {};
  const { due: _due, scheduledDate: _scheduledDate, scheduledTime: _scheduledTime, deadlineDate: _deadlineDate, ...result } = task;
  return result;
}

function dateOnly(value: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new ToolUsageError('Date must be a valid YYYY-MM-DD');
  }
}
function timed(value: string): void {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new ToolUsageError('Time must be RFC3339 with a timezone offset');
  }
  dateOnly(value.slice(0, 10));
  const [hour, minute, second] = value.slice(11, 19).split(':').map(Number);
  if (hour! > 23 || minute! > 59 || second! > 59) throw new ToolUsageError('Invalid RFC3339 time');
}
function timeRange(start: string, end: string, all: boolean): void {
  if (all) { dateOnly(start); dateOnly(end); } else { timed(start); timed(end); }
  if (Date.parse(end) <= Date.parse(start)) throw new ToolUsageError('end must be after start (all-day end is exclusive)');
}
async function attachment(file: string, directory?: string): Promise<Buffer> {
  if (!directory) throw new Error('Attachment directory is not configured');
  try {
    const root = await realpath(directory);
    const target = await realpath(isAbsolute(file) ? file : resolve(root, file));
    const rel = relative(root, target);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error();
    return await readSafeFile(target, GOOGLE_FILE_LIMIT);
  } catch {
    throw new Error('Attachment must be an accessible regular file inside the configured attachment directory, no larger than 10 MiB; symlink escapes are rejected');
  }
}
function buildFilterParams(criteriaInput: unknown, actionInput: unknown): { criteria: Record<string, unknown>; action: Record<string, unknown> } {
  const rawCriteria = isRecord(criteriaInput) ? criteriaInput : {};
  if (Object.keys(rawCriteria).length === 0) throw new ToolUsageError('criteria must specify at least one condition');
  if (rawCriteria.query !== undefined && (rawCriteria.contain_words !== undefined || rawCriteria.does_not_contain_words !== undefined)) {
    throw new ToolUsageError('criteria.query cannot be combined with contain_words or does_not_contain_words');
  }
  if ((rawCriteria.size !== undefined) !== (rawCriteria.size_comparison !== undefined)) {
    throw new ToolUsageError('criteria.size and criteria.size_comparison must be provided together');
  }
  const criteriaMap: Record<string, string> = {
    from: 'from',
    to: 'to',
    subject: 'subject',
    query: 'query',
    contain_words: 'containWords',
    does_not_contain_words: 'doesNotContainWords',
    has_attachment: 'hasAttachment',
    size: 'size',
    size_comparison: 'sizeComparison',
  };
  const criteria: Record<string, unknown> = {};
  for (const [src, dest] of Object.entries(criteriaMap)) {
    if (rawCriteria[src] !== undefined) criteria[dest] = rawCriteria[src];
  }
  const rawAction = isRecord(actionInput) ? actionInput : {};
  if (rawAction.add_label_ids === undefined && rawAction.remove_label_ids === undefined) {
    throw new ToolUsageError('filter_action must specify at least one of add_label_ids or remove_label_ids');
  }
  const action: Record<string, unknown> = {
    ...(rawAction.add_label_ids !== undefined ? { addLabelIds: rawAction.add_label_ids } : {}),
    ...(rawAction.remove_label_ids !== undefined ? { removeLabelIds: rawAction.remove_label_ids } : {}),
  };
  return { criteria, action };
}

function parseRecipients(field: string, value: unknown): string[] {
  const addresses = (value ?? []) as string[];
  for (const address of addresses) {
    if (!/^[a-zA-Z0-9!#$%&'*+\-/=?^_`{|}~]+(?:\.[a-zA-Z0-9!#$%&'*+\-/=?^_`{|}~]+)*@[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/.test(address)) {
      throw new ToolUsageError(`Invalid ${field} address: ${JSON.stringify(address)}`);
    }
  }
  return addresses;
}