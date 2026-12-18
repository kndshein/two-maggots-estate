// The Harvest connector's time entry results, in its own shapes, with made-up values.

/** As an MCP result: one content block with the connector's JSON in its text. */
export const harvestText = (o: unknown) => [{ type: 'text', text: JSON.stringify(o) }];

export const SAMPLE_NOTES = 'Sample widget\nhttps://linear.app/sample/issue/QQ-7';

/** A time entry with every field the connector gives. */
export const harvestEntry = (id: number, hours: number, spent_at: string, notes = SAMPLE_NOTES) => ({
  id,
  spent_at,
  hours,
  rounded_hours: hours,
  notes,
  user_id: 1001,
  user_name: 'Sample Person',
  project_id: 2001,
  project_name: 'Sample project',
  task_id: 3001,
  task_name: 'Development',
  billable: true,
  started_time: null as string | null,
  ended_time: null as string | null,
  is_running: false,
  timer_started_at: null as string | null,
  is_closed: false,
  approval_status: 'unsubmitted',
  is_invoiced: false,
  updated_at: `${spent_at}T12:00:00Z`,
});

type Entry = ReturnType<typeof harvestEntry>;

/** update_time_entry's result. */
export const updatedEntry = (entry: Entry) => harvestText({ time_entry: entry });

/** list_time_entries' result: one page, the whole list. */
export const listedEntries = (entries: Entry[]) =>
  harvestText({
    time_entries: entries,
    limit: 100,
    truncated: false,
    next_cursor: null,
    scope_limited: false,
  });
