import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { readSafeFile } from '../safe-file.js';
import { GoogleClient, GOOGLE_FILE_LIMIT, type GoogleApprovalHandler } from './google-client.js';
import { ApprovalPendingError, ToolUsageError } from './tool-errors.js';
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
const driveSnippetVerbosity = { type: 'string', enum: ['BRIEF', 'MEDIUM', 'DETAILED', 'MAX_ALLOWED'] };
const driveAppProperty = {
  type: 'object',
  properties: {
    name: str,
    value: anyString,
    isPublic: { type: 'boolean' },
  },
  required: ['name'],
  additionalProperties: false,
};
const driveDownloadRestriction = {
  type: 'object',
  properties: {
    restrictedReader: { type: 'boolean' },
    restrictedWriter: { type: 'boolean' },
  },
  additionalProperties: false,
};
const gmailDraftFormat = { type: 'string', enum: ['MINIMAL', 'FULL_CONTENT', 'METADATA_ONLY', 'PLAIN_TEXT', 'RAW'] };
const gmailThreadFormat = { type: 'string', enum: ['MINIMAL', 'FULL_CONTENT', 'METADATA_ONLY', 'PLAIN_TEXT'] };

const schemas: Record<string, { description: string; properties: Record<string, unknown>; required: string[] }> = {
  google_accounts_list: { description: 'List Google accounts, default status, connection status, gmail.modify and gmail.settings.basic permissions.', properties: {}, required: [] },
  gmail_trash: { description: 'Move messages to Trash, not permanent deletion. Gmail automatically permanently deletes them after 30 days. Omit account to use the default; use google_accounts_list to list accounts.', properties: { message_ids: messageIds, account }, required: ['message_ids'] },
  gmail_untrash: { description: 'Restore messages from Trash. Omit account to use the default; use google_accounts_list to list accounts.', properties: { message_ids: messageIds, account }, required: ['message_ids'] },
  gmail_update_labels: { description: 'Add or remove Gmail labels on up to 100 messages (e.g. remove INBOX to archive). Omit account to use the default; use google_accounts_list to list accounts.', properties: { message_ids: messageIds, add_label_ids: labelIds, remove_label_ids: labelIds, account }, required: ['message_ids'] },
  gmail_list_labels: { description: 'List Gmail system and user labels. Omit account to use the default; use google_accounts_list to list accounts.', properties: { account }, required: [] },
  gmail_list_filters: { description: 'List Gmail filters. Omit account to use the default; use google_accounts_list to list accounts.', properties: { page_size: count(50, 20), page_token: anyString, account }, required: [] },
  gmail_create_label: { description: 'Create a Gmail label. Omit account to use the default; use google_accounts_list to list accounts.', properties: { ...labelCreateFields, account }, required: ['display_name'] },
  gmail_update_label: { description: 'Update a Gmail label. Omit account to use the default; use google_accounts_list to list accounts.', properties: { label_id: str, ...labelUpdateFields, account }, required: ['label_id'] },
  gmail_create_filter: { description: 'Create a Gmail filter. Omit account to use the default; use google_accounts_list to list accounts.', properties: { criteria: filterCriteriaSchema, filter_action: filterActionSchema, account }, required: ['criteria', 'filter_action'] },
  google_gmail_search: { description: 'Search Gmail threads and return message metadata. Omit account to use the default; use google_accounts_list to list accounts.', properties: { query: str, max_results: count(50, 10), page_token: anyString, account }, required: ['query'] },
  google_gmail_read: { description: 'Read a Gmail message (plain text when available) plus attachment metadata; attachments are not downloaded. Omit account to use the default; use google_accounts_list to list accounts.', properties: { message_id: str, account }, required: ['message_id'] },
  gmail_send: { description: 'Send an email to multiple recipients, automatically appending the account’s Gmail signature. account is required so sends never fall back to the default account; use google_accounts_list to list accounts.', properties: { to: recipients, cc: recipients, bcc: recipients, subject: anyString, body: anyString, account, reply_to_message_id: replyToMessageId }, required: ['account', 'to', 'subject', 'body'] },
  gmail_draft: { description: 'Create an unsent email draft for multiple recipients, automatically appending the account’s Gmail signature. account is required so drafts never fall back to the default account; use google_accounts_list to list accounts.', properties: { to: recipients, cc: recipients, bcc: recipients, subject: anyString, body: anyString, account, reply_to_message_id: replyToMessageId }, required: ['account', 'to', 'subject', 'body'] },
  gmail_update_draft: { description: 'Update an existing Gmail draft. Omitted recipient/subject/body fields are preserved; providing body clears htmlBody and vice versa. account is required; use google_accounts_list to list accounts.', properties: { draft_id: str, to: recipients, cc: recipients, bcc: recipients, subject: anyString, body: anyString, html_body: anyString, account }, required: ['account', 'draft_id'] },
  gmail_forward: { description: 'Forward a Gmail message to one or more recipients (at least one of to, cc, or bcc). account is required so sends never fall back to the default account; use google_accounts_list to list accounts.', properties: { message_id: str, to: recipients, cc: recipients, bcc: recipients, forward_text: anyString, html_body: anyString, include_signature: { type: 'boolean', default: true }, account }, required: ['account', 'message_id'] },
  gmail_mark_spam: { description: 'Mark a Gmail message as Spam. Omit account to use the default; use google_accounts_list to list accounts.', properties: { message_id: str, account }, required: ['message_id'] },
  gmail_unmark_spam: { description: 'Unmark a Gmail message as Spam. Omit account to use the default; use google_accounts_list to list accounts.', properties: { message_id: str, account }, required: ['message_id'] },
  gmail_list_drafts: { description: 'List Gmail drafts, optionally filtered with a Gmail query. Omit account to use the default; use google_accounts_list to list accounts.', properties: { query: str, max_results: count(50, 20), page_token: anyString, view: { type: 'string', enum: ['DRAFT_VIEW_METADATA_ONLY', 'DRAFT_VIEW_FULL'] }, account }, required: [] },
  gmail_get_draft: { description: 'Get a single Gmail draft by draft_id. Omit account to use the default; use google_accounts_list to list accounts.', properties: { draft_id: str, message_format: gmailDraftFormat, account }, required: ['draft_id'] },
  gmail_get_thread: { description: 'Get all messages in a Gmail thread by thread_id. Omit account to use the default; use google_accounts_list to list accounts.', properties: { thread_id: str, message_format: gmailThreadFormat, account }, required: ['thread_id'] },
  google_calendar_list_events: { description: 'List calendar events; defaults to the primary calendar, start=now, and end=start+7 days. Timed values need timezone offsets.', properties: { calendar_id: str, start: str, end: str, max_results: count(250, 20), page_token: anyString }, required: [] },
  calendar_list_calendars: { description: 'List the authenticated user’s Google Calendars.', properties: { max_results: count(250, 100), page_token: anyString }, required: [] },
  calendar_get: { description: 'Get a single Google Calendar event by event_id. Defaults to the primary calendar.', properties: { event_id: str, calendar_id: str }, required: ['event_id'] },
  calendar_search: { description: 'Search Google Calendar events by query string.', properties: { query: str, max_results: count(50, 20), page_token: anyString }, required: ['query'] },
  calendar_create: { description: 'Create a calendar event. Set all_day=true for YYYY-MM-DD dates; end is the day after the last included day. Timed values use RFC3339 with timezone offsets. Defaults to the primary calendar.', properties: { summary: str, start: str, end: str, all_day: { type: 'boolean' }, description: anyString, location: anyString, calendar_id: str, recurrence: { type: 'array', items: anyString }, time_zone: str, attendees: recipients, notification_level: { type: 'string', enum: ['NONE', 'EXTERNAL_ONLY', 'ALL'] } }, required: ['summary', 'start', 'end'] },
  calendar_update: { description: 'Update supplied event fields only. Omit all_day to preserve the event type; setting it requires both start and end. All-day dates use YYYY-MM-DD with end one day after the last included day; timed values use RFC3339 with timezone offsets. Defaults to the primary calendar.', properties: { event_id: str, calendar_id: str, summary: str, start: str, end: str, all_day: { type: 'boolean' }, description: anyString, location: anyString, time_zone: str, add_attendees: recipients, remove_attendees: recipients, notification_level: { type: 'string', enum: ['NONE', 'EXTERNAL_ONLY', 'ALL'] } }, required: ['event_id'] },
  calendar_delete: { description: 'Delete a calendar event. Defaults to the primary calendar.', properties: { event_id: str, calendar_id: str }, required: ['event_id'] },
  calendar_respond: { description: 'Respond to a calendar event invitation (accepted, tentative, or declined). Defaults to the primary calendar.', properties: { event_id: str, response_status: { type: 'string', enum: ['accepted', 'tentative', 'declined'] }, calendar_id: str, response_comment: anyString, notification_level: { type: 'string', enum: ['NONE', 'EXTERNAL_ONLY', 'ALL'] } }, required: ['event_id', 'response_status'] },
  tasks_lists: { description: "List the authenticated user's Google Tasks task lists (the lists themselves, not the tasks inside a list). Returns each list's name and ID.", properties: { max_results: count(100, 20) }, required: [] },
  tasks_list: { description: 'List tasks; defaults to @default and excludes completed tasks.', properties: { task_list_id: str, show_completed: { type: 'boolean', default: false }, max_results: count(100, 20), page_token: anyString }, required: [] },
  tasks_get: { description: 'Get a single task by task_id (including completed or deleted tasks).', properties: { task_id: str }, required: ['task_id'] },
  tasks_create: { description: 'Create a task in task_list_id (list IDs come from tasks_lists); defaults to @default.', properties: { title: str, notes: anyString, task_list_id: { ...str, description: 'Task list ID for create (optional, defaults to @default) and update_list (required). List IDs come from google_tasks_read action=lists. Omit for update, complete, delete and create_list.' } }, required: ['title'] },
  tasks_update: { description: 'Update supplied task fields; empty notes clears notes.', properties: { task_id: str, title: str, notes: anyString }, required: ['task_id'] },
  tasks_complete: { description: 'Mark a task completed.', properties: { task_id: str }, required: ['task_id'] },
  tasks_uncomplete: { description: 'Mark a completed task as uncompleted.', properties: { task_id: str }, required: ['task_id'] },
  tasks_delete: { description: 'Delete a task.', properties: { task_id: str }, required: ['task_id'] },
  tasks_undelete: { description: 'Restore a deleted task.', properties: { task_id: str }, required: ['task_id'] },
  tasks_move: { description: 'Move a task within its task list or to another task list.', properties: { task_id: str, destination_task_list_id: str, preceding_task_id: str }, required: ['task_id'] },
  tasks_create_list: { description: 'Create a new Google Tasks task list.', properties: { title: str }, required: ['title'] },
  tasks_update_list: { description: 'Rename an existing Google Tasks task list.', properties: { task_list_id: { ...str, description: 'Task list ID for create (optional, defaults to @default) and update_list (required). List IDs come from google_tasks_read action=lists. Omit for update, complete, delete and create_list.' }, title: str }, required: ['task_list_id', 'title'] },
  google_drive_search: { description: 'Search Drive by filename substring, excluding trash.', properties: { query: str, max_results: count(100, 10), page_token: anyString }, required: ['query'] },
  google_drive_read: { description: 'Read a Drive file as text (Docs, Sheets, Slides, and text files).', properties: { file_id: str }, required: ['file_id'] },
  google_drive_upload: { description: 'Create a new Drive file; never overwrite. Provide content or file_path, not both. file_path must be inside the configured attachment directory; relative paths use that directory.', properties: { name: str, content: anyString, file_path: str, mime_type: str, folder_id: str }, required: ['name'] },
  drive_create: { description: 'Create a new Google Drive file, folder, or native Google Workspace file (Docs, Sheets, Slides). Omit content/file_path to create an empty file/folder with mime_type (e.g. application/vnd.google-apps.spreadsheet, application/vnd.google-apps.document, application/vnd.google-apps.folder).', properties: { title: str, mime_type: str, parent_id: str, content: anyString, file_path: str, convert_to_google_type: { type: 'boolean', default: true } }, required: ['title'] },
  drive_metadata: { description: 'Get metadata (and optional content snippets/rich metadata) for a Drive file.', properties: { file_id: str, include_rich_metadata: { type: 'boolean' }, include_externality_state: { type: 'boolean' }, exclude_content_snippets: { type: 'boolean' }, snippet_verbosity: driveSnippetVerbosity }, required: ['file_id'] },
  drive_recent: { description: 'List recent Drive files.', properties: { max_results: count(100, 20), page_token: anyString, order_by: str, include_externality_state: { type: 'boolean' }, exclude_content_snippets: { type: 'boolean' }, snippet_verbosity: driveSnippetVerbosity }, required: [] },
  drive_update: { description: 'Update Drive file metadata, parent folder, starred/locked state, or app properties.', properties: { file_id: str, title: str, description: anyString, parent_id: str, starred: { type: 'boolean' }, folder_color_rgb: str, read_only: { type: 'boolean' }, read_only_reason: anyString, writers_can_share: { type: 'boolean' }, inherited_permissions_disabled: { type: 'boolean' }, etag: str, download_restriction: driveDownloadRestriction, upsert_app_properties: { type: 'array', items: driveAppProperty, minItems: 1 }, remove_app_properties: { type: 'array', items: driveAppProperty, minItems: 1 } }, required: ['file_id'] },
  drive_copy: { description: 'Copy a Drive file.', properties: { file_id: str, title: str, parent_id: str, pregenerated_id: str }, required: ['file_id'] },
  drive_trash: { description: 'Move a Drive file to Trash.', properties: { file_id: str }, required: ['file_id'] },
  drive_upload_revision: { description: 'Upload a new revision for an existing blob Drive file. Provide content or file_path, not both.', properties: { file_id: str, content: anyString, file_path: str, mime_type: str, etag: str }, required: ['file_id'] },
  google_docs_read: { description: 'Read a Google Doc by document_id, optionally including comments.', properties: { document_id: str, include_comments: { type: 'boolean', default: false } }, required: ['document_id'] },
  google_docs_update: { description: 'Apply Google Docs batchUpdate requests to a Google Doc.', properties: { document_id: str, requests: { type: 'array', items: { type: 'object', additionalProperties: true }, minItems: 1, description: 'Google Docs API batchUpdate request objects.' } }, required: ['document_id', 'requests'] },
  sheets_spreadsheet: { description: 'Read spreadsheet metadata and sheet list, optionally with grid data or ranges.', properties: { spreadsheet_id: str, ranges: sheetRanges, include_grid_data: { type: 'boolean', default: false }, include_comments: { type: 'boolean', default: false } }, required: ['spreadsheet_id'] },
  sheets_values: { description: 'Read cell values from a single A1 range in a Google Sheet.', properties: { spreadsheet_id: str, range: str }, required: ['spreadsheet_id', 'range'] },
  sheets_update: { description: 'Write cell values to an A1 range in a Google Sheet.', properties: { spreadsheet_id: str, range: str, values: sheetValues }, required: ['spreadsheet_id', 'range', 'values'] },
  sheets_append: { description: 'Append rows after a table in a Google Sheet A1 range.', properties: { spreadsheet_id: str, range: str, values: sheetValues }, required: ['spreadsheet_id', 'range', 'values'] },
  sheets_clear: { description: 'Clear cell values in one or more A1 ranges of a Google Sheet.', properties: { spreadsheet_id: str, ranges: sheetRanges }, required: ['spreadsheet_id', 'ranges'] },
  sheets_batch_update: { description: 'Apply Google Sheets API batchUpdate requests to a spreadsheet.', properties: { spreadsheet_id: str, requests: { type: 'array', items: { type: 'object', additionalProperties: true }, minItems: 1, description: 'Google Sheets API batchUpdate request objects.' }, required_revision_id: str }, required: ['spreadsheet_id', 'requests'] },
  sheets_update_formulas: { description: 'Write formula strings (starting with =) to an A1 range in a Google Sheet.', properties: { spreadsheet_id: str, range: str, formulas: sheetValues }, required: ['spreadsheet_id', 'range', 'formulas'] },
  sheets_insert_dimension: { description: 'Insert rows or columns into a sheet by 0-based start_index (inclusive) and end_index (exclusive).', properties: { spreadsheet_id: str, sheet_id: { type: 'integer', minimum: 0 }, dimension: { type: 'string', enum: ['ROWS', 'COLUMNS'] }, start_index: { type: 'integer', minimum: 0 }, end_index: { type: 'integer', minimum: 1 }, inherit_from_before: { type: 'boolean' } }, required: ['spreadsheet_id', 'sheet_id', 'dimension', 'start_index', 'end_index'] },
  sheets_copy_sheet: { description: 'Copy a sheet from one Google Spreadsheet to another.', properties: { spreadsheet_id: str, sheet_id: { type: 'integer', minimum: 0 }, destination_spreadsheet_id: str }, required: ['spreadsheet_id', 'sheet_id', 'destination_spreadsheet_id'] },
};

const googleGroups: Record<string, Record<string, string>> = {
  google_gmail_manage: { send: 'gmail_send', create_draft: 'gmail_draft', update_draft: 'gmail_update_draft', forward: 'gmail_forward', trash: 'gmail_trash', untrash: 'gmail_untrash', mark_spam: 'gmail_mark_spam', unmark_spam: 'gmail_unmark_spam', update_labels: 'gmail_update_labels' },
  google_gmail_read_extra: { list_drafts: 'gmail_list_drafts', get_thread: 'gmail_get_thread', get_draft: 'gmail_get_draft' },
  google_gmail_settings_read: { labels: 'gmail_list_labels', filters: 'gmail_list_filters' },
  google_gmail_settings_manage: { create_label: 'gmail_create_label', update_label: 'gmail_update_label', create_filter: 'gmail_create_filter' },
  google_calendar_read: { calendars: 'calendar_list_calendars', get: 'calendar_get', search: 'calendar_search' },
  google_calendar_manage: { create: 'calendar_create', update: 'calendar_update', delete: 'calendar_delete', respond: 'calendar_respond' },
  google_tasks_read: { lists: 'tasks_lists', list: 'tasks_list', get: 'tasks_get' },
  google_tasks_manage: { create: 'tasks_create', update: 'tasks_update', complete: 'tasks_complete', uncomplete: 'tasks_uncomplete', delete: 'tasks_delete', undelete: 'tasks_undelete', move: 'tasks_move', create_list: 'tasks_create_list', update_list: 'tasks_update_list' },
  google_drive_manage: { create: 'drive_create', metadata: 'drive_metadata', recent: 'drive_recent', update: 'drive_update', copy: 'drive_copy', trash: 'drive_trash', upload_revision: 'drive_upload_revision' },
  google_sheets_read: { spreadsheet: 'sheets_spreadsheet', values: 'sheets_values' },
  google_sheets_manage: { update: 'sheets_update', append: 'sheets_append', clear: 'sheets_clear', batch_update: 'sheets_batch_update', update_formulas: 'sheets_update_formulas', insert_dimension: 'sheets_insert_dimension', copy_sheet: 'sheets_copy_sheet' },
};

const googleGroupDescriptions: Record<string, string> = {
  google_gmail_manage: `Manage Gmail messages and drafts.\nsend — Send an email to multiple recipients, automatically appending the account’s Gmail signature; required account, to, subject, body; optional cc, bcc, reply_to_message_id.\ncreate_draft — Create an unsent email draft for multiple recipients, automatically appending the account’s Gmail signature; required account, to, subject, body; optional cc, bcc, reply_to_message_id.\nupdate_draft — Update an existing draft; required account, draft_id; optional to, cc, bcc, subject, body, html_body (omitted fields are preserved).\nforward — Forward a message; required account, message_id and at least one of to, cc, bcc; optional forward_text, html_body, include_signature.\nFor replies, subject is usually Re: followed by the original subject.\ntrash — Move up to 100 messages to Trash, not permanent deletion; Gmail permanently deletes them after 30 days; required message_ids; optional account (defaults to default account).\nuntrash — Restore up to 100 messages from Trash; required message_ids; optional account (defaults to default account).\nmark_spam — Mark a message as Spam; required message_id; optional account.\nunmark_spam — Unmark a message as Spam; required message_id; optional account.\nupdate_labels — Add or remove labels on up to 100 messages (e.g. remove INBOX to archive, remove UNREAD to mark read, or add custom label IDs); required message_ids; at least one of add_label_ids or remove_label_ids; optional account.`,
  google_gmail_read_extra: `Read Gmail drafts and threads.\nlist_drafts — List drafts; optional query, max_results, page_token, view (DRAFT_VIEW_METADATA_ONLY|DRAFT_VIEW_FULL), account.\nget_draft — Read a single draft; required draft_id; optional message_format (MINIMAL|FULL_CONTENT|METADATA_ONLY|PLAIN_TEXT|RAW), account.\nget_thread — Read all messages in a thread; required thread_id; optional message_format (MINIMAL|FULL_CONTENT|METADATA_ONLY|PLAIN_TEXT), account.`,
  google_gmail_settings_read: `Read Gmail labels and filters.\nlabels — List system and user labels; optional account.\nfilters — List Gmail filters; optional page_size, page_token, account.`,
  google_gmail_settings_manage: `Manage Gmail labels and filters.\ncreate_label — Create a label; required display_name; optional auto_create_parent_labels, color_preset, message_list_visibility (SHOW|HIDE), label_list_visibility (LABEL_SHOW|LABEL_SHOW_IF_UNREAD|LABEL_HIDE), account.\nupdate_label — Update a label; required label_id and at least one field to update; optional account.\ncreate_filter — Create a filter; required criteria and filter_action; optional account.`,
  google_calendar_read: `Read Google Calendars and events.\ncalendars — List calendars; optional max_results, page_token.\nget — Get a single event; required event_id; optional calendar_id (defaults to primary).\nsearch — Search events by text query; required query; optional max_results, page_token.`,
  google_calendar_manage: `Create, update, delete or respond to calendar events.\ncreate — Create an event; required summary, start, end; all_day uses YYYY-MM-DD with exclusive end, timed values need RFC3339 offsets; optional recurrence as RFC 5545 lines (e.g. RRULE:FREQ=YEARLY), timed recurring events also need time_zone (IANA), attendees (email list), notification_level (NONE|EXTERNAL_ONLY|ALL); defaults to primary calendar.\nupdate — Update supplied event fields only; required event_id; omit all_day to preserve type, setting it requires start and end; optional add_attendees, remove_attendees, notification_level; defaults to primary calendar.\ndelete — Delete an event; required event_id; defaults to primary calendar.\nrespond — Respond to an event invitation; required event_id, response_status (accepted|tentative|declined); optional calendar_id, response_comment, notification_level (NONE|EXTERNAL_ONLY|ALL).`,
  google_tasks_read: `Read Google Tasks lists and tasks.\nlists — List task lists, not their tasks; returns names and IDs.\nlist — List tasks; defaults to @default and excludes completed tasks; optional task_list_id, show_completed, max_results, page_token.\nget — Get a single task by task_id (including completed or deleted tasks); required task_id.`,
  google_tasks_manage: `Manage Google Tasks and task lists.\ncreate — Create a task; required title; optional notes and task_list_id (list IDs come from google_tasks_read action=lists); defaults to @default.\nupdate — Update supplied task fields; required task_id; optional title and notes (empty notes clears notes).\ncomplete — Mark a task completed; required task_id.\nuncomplete — Mark a completed task as uncompleted; required task_id.\ndelete — Delete a task; required task_id.\nundelete — Restore a deleted task; required task_id.\nmove — Move a task within its list or to another list; required task_id; optional destination_task_list_id, preceding_task_id.\ncreate_list — Create a new task list; required title.\nupdate_list — Rename an existing task list; required task_list_id and title.`,
  google_drive_manage: `Manage Google Drive files.\ncreate — Create a new Drive file, folder, or native Google Workspace file (Docs, Sheets, Slides); required title; optional mime_type (e.g. application/vnd.google-apps.spreadsheet, application/vnd.google-apps.document, application/vnd.google-apps.folder), parent_id, content or file_path, convert_to_google_type (default true).\nmetadata — Get file metadata; required file_id; optional include_rich_metadata, include_externality_state, exclude_content_snippets, snippet_verbosity.\nrecent — List recent files; optional max_results, page_token, order_by, include_externality_state, exclude_content_snippets, snippet_verbosity.\nupdate — Update file metadata, parent folder, starred/locked state, or app properties; required file_id and at least one field to update.\ncopy — Copy a file; required file_id; optional title, parent_id, pregenerated_id.\ntrash — Move a file to Trash; required file_id.\nupload_revision — Upload a new revision for an existing blob file; required file_id and exactly one of content or file_path; optional mime_type, etag.`,
  google_sheets_read: `Read Google Sheets metadata or cell values.\nspreadsheet — Get spreadsheet title, sheets and optional grid data; required spreadsheet_id; optional ranges, include_grid_data, include_comments.\nvalues — Read cell values in an A1 range; required spreadsheet_id, range.`,
  google_sheets_manage: `Modify Google Sheets values, formulas, structure, or sheets.\nupdate — Overwrite values in an A1 range; required spreadsheet_id, range, values.\nappend — Append rows after a table in an A1 range; required spreadsheet_id, range, values.\nclear — Clear cell values in one or more A1 ranges; required spreadsheet_id, ranges.\nbatch_update — Apply Sheets API batchUpdate requests; required spreadsheet_id, requests; optional required_revision_id.\nupdate_formulas — Write formula strings (starting with =) to an A1 range; required spreadsheet_id, range, formulas.\ninsert_dimension — Insert rows or columns; required spreadsheet_id, sheet_id, dimension (ROWS|COLUMNS), start_index, end_index; optional inherit_from_before.\ncopy_sheet — Copy a sheet to another spreadsheet; required spreadsheet_id, sheet_id, destination_spreadsheet_id.`,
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
  description?: string;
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
    execute: async (name, args, context) => {
      try {
        if (!Object.hasOwn(googleGroups, name)) {
          if (groupedOperations.has(name)) throw new ToolUsageError('Unknown Google tool');
          return await execute(client, name, args, attachmentDir, context);
        }
        const actions = googleGroups[name]!;
        if (typeof args.action !== 'string' || !Object.hasOwn(actions, args.action)) {
          throw new ToolUsageError(`Unknown or missing action. Valid actions: ${Object.keys(actions).join(', ')}`);
        }
        const { action, ...operationArgs } = args;
        return await execute(client, actions[action as string]!, operationArgs, attachmentDir, context);
      } catch (error) {
        if (error instanceof ApprovalPendingError) {
          return {
            status: 'pending_approval',
            approval_id: error.approvalId,
            message: '已送出 Discord 確認按鈕，等待主人點選（5 分鐘內有效）。結果會在點選或逾時後以背景通知回報；請勿重試或假設已執行。',
          };
        }
        throw error;
      }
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
    ...(context?.description ? { description: context.description } : {}),
  });

  if (n === 'google_accounts_list') return { accounts: await c.accounts() };
  const gmailAccount = /^(google_)?gmail_/.test(n) ? await c.account(a.account as string | undefined) : undefined;

  if (n === 'gmail_trash' || n === 'gmail_untrash') {
    await c.requireModify(gmailAccount!);
    const tool = n === 'gmail_trash' ? 'trash_message' : 'untrash_message';
    const results: { id: string; ok: boolean; status?: 'pending_approval'; approval_id?: string; error?: string }[] = [];
    for (const id of a.message_ids as string[]) {
      try {
        await c.call('gmail', tool, { messageId: id }, callOpts(gmailAccount));
        results.push({ id, ok: true });
      } catch (error) {
        if (error instanceof ApprovalPendingError) {
          results.push({ id, ok: false, status: 'pending_approval', approval_id: error.approvalId });
        } else {
          results.push({ id, ok: false, error: error instanceof Error ? error.message : 'Google MCP request failed' });
        }
      }
    }
    return { results };
  }

  if (n === 'gmail_update_labels') {
    const add = a.add_label_ids as string[] | undefined;
    const remove = a.remove_label_ids as string[] | undefined;
    if (!add && !remove) throw new ToolUsageError('At least one of add_label_ids or remove_label_ids must be supplied');
    await c.requireModify(gmailAccount!);
    const results: { id: string; ok: boolean; status?: 'pending_approval'; approval_id?: string; error?: string }[] = [];
    for (const id of a.message_ids as string[]) {
      try {
        await c.call('gmail', 'update_message_labels', {
          messageId: id,
          ...(add ? { addLabelIds: add } : {}),
          ...(remove ? { removeLabelIds: remove } : {}),
        }, callOpts(gmailAccount));
        results.push({ id, ok: true });
      } catch (error) {
        if (error instanceof ApprovalPendingError) {
          results.push({ id, ok: false, status: 'pending_approval', approval_id: error.approvalId });
        } else {
          results.push({ id, ok: false, error: error instanceof Error ? error.message : 'Google MCP request failed' });
        }
      }
    }
    return { results };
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

  if (n === 'gmail_create_filter') {
    await c.requireSettingsBasic(gmailAccount!);
    const { criteria, action } = buildFilterParams(a.criteria, a.filter_action);
    return c.call('gmail', 'create_filter', { criteria, action }, callOpts(gmailAccount));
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

  if (n === 'gmail_update_draft') {
    const params: Record<string, unknown> = { draftId: s('draft_id') };
    let changed = 0;
    for (const field of ['to', 'cc', 'bcc'] as const) {
      if (a[field] !== undefined) {
        params[field] = parseRecipients(field, a[field]);
        changed++;
      }
    }
    if (a.subject !== undefined) {
      const subject = s('subject');
      if (/[\r\n\x00]/.test(subject)) throw new ToolUsageError('Subject cannot contain CR, LF or NUL');
      params.subject = subject;
      changed++;
    }
    if (a.body !== undefined) { params.body = s('body'); changed++; }
    if (a.html_body !== undefined) { params.htmlBody = s('html_body'); changed++; }
    if (!changed) throw new ToolUsageError('At least one draft field must be supplied');
    return c.call('gmail', 'update_draft', params, callOpts(gmailAccount));
  }

  if (n === 'gmail_forward') {
    const to = parseRecipients('to', a.to);
    const cc = parseRecipients('cc', a.cc);
    const bcc = parseRecipients('bcc', a.bcc);
    if (!to.length && !cc.length && !bcc.length) {
      throw new ToolUsageError('At least one recipient across to, cc, or bcc is required');
    }
    return c.call('gmail', 'forward', {
      messageId: s('message_id'),
      ...(to.length ? { to } : {}),
      ...(cc.length ? { cc } : {}),
      ...(bcc.length ? { bcc } : {}),
      ...(a.forward_text !== undefined ? { forwardText: s('forward_text') } : {}),
      ...(a.html_body !== undefined ? { htmlBody: s('html_body') } : {}),
      includeSignature: a.include_signature !== undefined ? Boolean(a.include_signature) : true,
    }, callOpts(gmailAccount));
  }

  if (n === 'gmail_mark_spam' || n === 'gmail_unmark_spam') {
    await c.requireModify(gmailAccount!);
    const tool = n === 'gmail_mark_spam' ? 'mark_message_spam' : 'unmark_message_spam';
    return c.call('gmail', tool, { messageId: s('message_id') }, callOpts(gmailAccount));
  }

  if (n === 'gmail_list_drafts') {
    return c.call('gmail', 'list_drafts', {
      pageSize: num('max_results', 20),
      ...(s('page_token') ? { pageToken: s('page_token') } : {}),
      ...(s('query') ? { query: s('query') } : {}),
      ...(a.view !== undefined ? { view: s('view') } : {}),
    }, callOpts(gmailAccount));
  }

  if (n === 'gmail_get_draft' || n === 'gmail_get_thread') {
    const isDraft = n === 'gmail_get_draft';
    return c.call('gmail', isDraft ? 'get_draft' : 'get_thread', {
      ...(isDraft ? { draftId: s('draft_id') } : { threadId: s('thread_id') }),
      messageFormat: s('message_format', 'PLAIN_TEXT'),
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
    if (create && a.attendees !== undefined) {
      params.attendees = parseRecipients('attendees', a.attendees).map(email => ({ email }));
    }
    if (!create && a.add_attendees !== undefined) {
      params.addedAttendees = parseRecipients('add_attendees', a.add_attendees).map(email => ({ email }));
    }
    if (!create && a.remove_attendees !== undefined) {
      params.removedAttendeeEmails = parseRecipients('remove_attendees', a.remove_attendees);
    }
    if (a.notification_level !== undefined) params.notificationLevel = s('notification_level');
    const fieldCount = Object.keys(params).filter(k => k !== 'calendarId' && k !== 'eventId' && k !== 'notificationLevel').length;
    if (!fieldCount) throw new ToolUsageError('At least one event field must be supplied');
    return c.call('calendar', create ? 'create_event' : 'update_event', params, callOpts());
  }

  if (n === 'calendar_delete') {
    return c.call('calendar', 'delete_event', {
      calendarId: s('calendar_id', 'primary'),
      eventId: s('event_id'),
    }, callOpts());
  }

  if (n === 'calendar_list_calendars') {
    return c.call('calendar', 'list_calendars', {
      pageSize: num('max_results', 100),
      ...(s('page_token') ? { pageToken: s('page_token') } : {}),
    }, callOpts());
  }

  if (n === 'calendar_get') {
    return c.call('calendar', 'get_event', {
      calendarId: s('calendar_id', 'primary'),
      eventId: s('event_id'),
    }, callOpts());
  }

  if (n === 'calendar_search') {
    const query = s('query');
    if (!query.trim()) throw new ToolUsageError('query must contain at least one non-whitespace character');
    return c.call('calendar', 'search_events', {
      query,
      pageSize: num('max_results', 20),
      ...(s('page_token') ? { pageToken: s('page_token') } : {}),
    }, callOpts());
  }

  if (n === 'calendar_respond') {
    return c.call('calendar', 'respond_to_event', {
      calendarId: s('calendar_id', 'primary'),
      eventId: s('event_id'),
      responseStatus: s('response_status'),
      ...(a.response_comment !== undefined ? { responseComment: s('response_comment') } : {}),
      ...(a.notification_level !== undefined ? { notificationLevel: s('notification_level') } : {}),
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

  if (n === 'tasks_complete' || n === 'tasks_uncomplete' || n === 'tasks_get' || n === 'tasks_undelete') {
    const toolMap: Record<string, string> = {
      tasks_complete: 'complete_task',
      tasks_uncomplete: 'uncomplete_task',
      tasks_get: 'get_task',
      tasks_undelete: 'undelete_task',
    };
    return withoutTaskDue(await c.call('tasks', toolMap[n]!, { taskId: s('task_id') }, callOpts()));
  }

  if (n === 'tasks_move') {
    const rawDest = a.destination_task_list_id !== undefined ? s('destination_task_list_id') : undefined;
    return withoutTaskDue(await c.call('tasks', 'move_task', {
      taskId: s('task_id'),
      ...(rawDest !== undefined ? { destinationTaskListId: rawDest === '@default' ? '~default' : rawDest } : {}),
      ...(a.preceding_task_id !== undefined ? { precedingTaskId: s('preceding_task_id') } : {}),
    }, callOpts()));
  }

  if (n === 'tasks_delete') {
    return c.call('tasks', 'delete_task', { taskId: s('task_id') }, callOpts());
  }

  if (n === 'tasks_create_list') {
    return c.call('tasks', 'create_task_list', { title: s('title') }, callOpts());
  }

  if (n === 'tasks_update_list') {
    return c.call('tasks', 'update_task_list', { taskListId: s('task_list_id'), title: s('title') }, callOpts());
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
    const payload = await prepareDriveUploadContent(a, attachmentDir);
    return c.call('drive', 'create_file', {
      title: s('name'),
      disableConversionToGoogleType: true,
      ...(a.folder_id !== undefined ? { parentId: s('folder_id') } : {}),
      ...payload,
    }, callOpts());
  }

  if (n === 'drive_create') {
    const hasContent = a.content !== undefined || a.file_path !== undefined;
    if (hasContent) {
      const payload = await prepareDriveUploadContent(a, attachmentDir);
      return c.call('drive', 'create_file', {
        title: s('title'),
        ...(a.parent_id !== undefined ? { parentId: s('parent_id') } : {}),
        ...(a.convert_to_google_type === false ? { disableConversionToGoogleType: true } : {}),
        ...payload,
      }, callOpts());
    }
    const mime = a.mime_type !== undefined ? s('mime_type') : undefined;
    if (mime !== undefined && !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(mime)) {
      throw new ToolUsageError('mime_type must be a MIME type without parameters or newlines');
    }
    return c.call('drive', 'create_file', {
      title: s('title'),
      ...(a.parent_id !== undefined ? { parentId: s('parent_id') } : {}),
      ...(mime !== undefined ? { contentMimeType: mime } : {}),
    }, callOpts());
  }

  if (n === 'drive_metadata') {
    if (a.exclude_content_snippets === true && a.snippet_verbosity !== undefined) {
      throw new ToolUsageError('snippet_verbosity cannot be set when exclude_content_snippets is true');
    }
    return c.call('drive', 'get_file_metadata', {
      fileId: s('file_id'),
      ...(a.include_rich_metadata !== undefined ? { includeRichMetadata: a.include_rich_metadata } : {}),
      ...(a.include_externality_state !== undefined ? { includeExternalityState: a.include_externality_state } : {}),
      ...(a.exclude_content_snippets !== undefined ? { excludeContentSnippets: a.exclude_content_snippets } : {}),
      ...(a.snippet_verbosity !== undefined ? { snippetVerbosity: s('snippet_verbosity') } : {}),
    }, callOpts());
  }

  if (n === 'drive_recent') {
    if (a.exclude_content_snippets === true && a.snippet_verbosity !== undefined) {
      throw new ToolUsageError('snippet_verbosity cannot be set when exclude_content_snippets is true');
    }
    const r = await c.call('drive', 'list_recent_files', {
      pageSize: num('max_results', 20),
      ...(s('page_token') ? { pageToken: s('page_token') } : {}),
      ...(s('order_by') ? { orderBy: s('order_by') } : {}),
      ...(a.include_externality_state !== undefined ? { includeExternalityState: a.include_externality_state } : {}),
      ...(a.exclude_content_snippets !== undefined ? { excludeContentSnippets: a.exclude_content_snippets } : {}),
      ...(a.snippet_verbosity !== undefined ? { snippetVerbosity: s('snippet_verbosity') } : {}),
    }, callOpts());
    return { files: r.files ?? [], next_page_token: r.nextPageToken ?? null };
  }

  if (n === 'drive_update') {
    if (a.read_only_reason !== undefined && a.read_only !== true) {
      throw new ToolUsageError('read_only_reason can only be set when read_only is true');
    }
    const fieldMap: Record<string, string> = {
      title: 'title',
      description: 'description',
      parent_id: 'parentId',
      starred: 'starred',
      folder_color_rgb: 'folderColorRgb',
      read_only: 'readOnly',
      read_only_reason: 'readOnlyReason',
      writers_can_share: 'writersCanShare',
      inherited_permissions_disabled: 'inheritedPermissionsDisabled',
      download_restriction: 'downloadRestriction',
      upsert_app_properties: 'upsertAppProperties',
      remove_app_properties: 'removeAppProperties',
    };
    const params: Record<string, unknown> = {
      fileId: s('file_id'),
      ...(a.etag !== undefined ? { etag: s('etag') } : {}),
    };
    let changed = 0;
    for (const [src, dest] of Object.entries(fieldMap)) {
      if (a[src] !== undefined) {
        params[dest] = a[src];
        changed++;
      }
    }
    if (!changed) throw new ToolUsageError('At least one file update field must be supplied');
    return c.call('drive', 'update_file', params, callOpts());
  }

  if (n === 'drive_copy') {
    return c.call('drive', 'copy_file', {
      fileId: s('file_id'),
      ...(a.title !== undefined ? { title: s('title') } : {}),
      ...(a.parent_id !== undefined ? { parentId: s('parent_id') } : {}),
      ...(a.pregenerated_id !== undefined ? { pregeneratedId: s('pregenerated_id') } : {}),
    }, callOpts());
  }

  if (n === 'drive_trash') {
    return c.call('drive', 'trash_file', { fileId: s('file_id') }, callOpts());
  }

  if (n === 'drive_upload_revision') {
    const payload = await prepareDriveUploadContent(a, attachmentDir);
    return c.call('drive', 'upload_file_revision', {
      fileId: s('file_id'),
      ...(a.etag !== undefined ? { etag: s('etag') } : {}),
      ...payload,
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

  if (n === 'sheets_batch_update') {
    return c.call('sheets', 'update_spreadsheet', {
      spreadsheetId: s('spreadsheet_id'),
      requests: a.requests,
      ...(a.required_revision_id !== undefined ? { writeControl: { requiredRevisionId: s('required_revision_id') } } : {}),
    }, callOpts());
  }

  if (n === 'sheets_update_formulas') {
    return c.call('sheets', 'update_formulas', {
      spreadsheetId: s('spreadsheet_id'),
      range: s('range'),
      formulas: a.formulas,
    }, callOpts());
  }

  if (n === 'sheets_insert_dimension') {
    if ((a.end_index as number) <= (a.start_index as number)) {
      throw new ToolUsageError('end_index must be greater than start_index');
    }
    if (a.inherit_from_before === true && (a.start_index as number) === 0) {
      throw new ToolUsageError('inherit_from_before=true requires start_index > 0');
    }
    return c.call('sheets', 'insert_dimension', {
      spreadsheetId: s('spreadsheet_id'),
      sheetId: a.sheet_id,
      dimension: s('dimension'),
      startIndex: a.start_index,
      endIndex: a.end_index,
      ...(a.inherit_from_before !== undefined ? { inheritFromBefore: a.inherit_from_before } : {}),
    }, callOpts());
  }

  if (n === 'sheets_copy_sheet') {
    return c.call('sheets', 'copy_sheet_to_another_spreadsheet', {
      spreadsheetId: s('spreadsheet_id'),
      sheetId: a.sheet_id,
      destinationSpreadsheetId: s('destination_spreadsheet_id'),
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
async function prepareDriveUploadContent(
  a: Record<string, unknown>,
  attachmentDir?: string,
): Promise<{ contentMimeType: string; textContent?: string; base64Content?: string }> {
  if ((a.content !== undefined) === (a.file_path !== undefined)) {
    throw new ToolUsageError('Provide exactly one of content or file_path');
  }
  const bytes = a.file_path !== undefined
    ? await attachment(a.file_path as string, attachmentDir)
    : Buffer.from(a.content as string, 'utf8');
  if (bytes.length > GOOGLE_FILE_LIMIT) throw new Error('Upload exceeds the 10 MiB limit');
  const mime = (a.mime_type as string | undefined) ?? 'text/plain';
  if (!/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(mime)) {
    throw new ToolUsageError('mime_type must be a MIME type without parameters or newlines');
  }
  const isText = a.content !== undefined || mime.startsWith('text/') || mime === 'application/json';
  return {
    contentMimeType: mime,
    ...(isText ? { textContent: bytes.toString('utf8') } : { base64Content: bytes.toString('base64') }),
  };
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