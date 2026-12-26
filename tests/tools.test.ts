import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Task } from "../extension/src/2do";
import createTask, { confirmation } from "../extension/src/tools/create-task";
import getListsAndTags from "../extension/src/tools/get-lists-and-tags";
import getTasks from "../extension/src/tools/get-tasks";

const { runAppleScript } = vi.hoisted(() => ({ runAppleScript: vi.fn() }));
vi.mock("@raycast/utils", () => ({
  runAppleScript,
  withCache: (fn: () => unknown) => Object.assign(fn, { clearCache: () => {} }),
}));
vi.mock("@raycast/api", () => ({
  Form: {
    DatePicker: {
      isFullDay: (d?: Date | null) => !!d && d.getMilliseconds() === 1,
    },
  },
}));

const task = (over: Partial<Task> = {}): Task => ({
  task_id: "t1",
  title: "Buy milk",
  notes: "",
  list_id: "inbox",
  list_title: "Inbox",
  completed: false,
  starred: false,
  priority: "none",
  tags: [],
  task_type: "normal",
  action: { type: "none" },
  presentation: { is_overdue: false },
  ...over,
});

// Answers each 2Do command from `replies`; a command without one fails the test.
const reply = (replies: Record<string, unknown>) =>
  runAppleScript.mockImplementation(async (_s: string, [command]: string[]) => {
    if (!(command in replies)) throw new Error(`unexpected ${command}`);
    return JSON.stringify(replies[command]);
  });
const page = (tasks: Task[]) => ({
  tasks,
  item_count: tasks.length,
  total_count: tasks.length,
});
const sent = (name: string) =>
  runAppleScript.mock.calls
    .map(([, [command, args]]) => [command, JSON.parse(args)])
    .filter(([command]) => command === name)
    .map(([, args]) => args);

beforeEach(() => {
  runAppleScript.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("get-lists-and-tags", () => {
  it("returns IDs and scopes, without archived lists", async () => {
    reply({
      list_lists: {
        list: [
          { list_id: "a", collection_id: "list:a", title: "Work" },
          { list_id: "b", collection_id: "list:b", title: "Old", archived: true },
        ],
      },
      list_smart_lists: {
        smart_lists: [{ smart_list_id: "s", collection_id: "smart-list:s", title: "Soon" }],
      },
      list_tags: {
        tags: [
          { tag_id: "x", title: "Home", paused: false },
          { tag_id: "y", title: "Someday", paused: true },
        ],
      },
    });
    await expect(getListsAndTags()).resolves.toEqual({
      lists: [{ listId: "a", title: "Work", scope: "list:a" }],
      smartLists: [{ title: "Soon", scope: "smart-list:s" }],
      tags: [
        { tagId: "x", title: "Home" },
        { tagId: "y", title: "Someday", pausedScope: "paused-tag:y" },
      ],
    });
  });
});

describe("get-tasks", () => {
  it("defaults to all open tasks and says what is left out", async () => {
    reply({ query_tasks: page([task(), task({ task_id: "t2", start_date: "2999-01-01" })]) });
    const result = await getTasks({});
    expect(result.tasks).toEqual([{ taskId: "t1", title: "Buy milk", list: "Inbox" }]);
    expect(result.truncated).toBe(false);
    expect(result.count).toBe(1);
    expect(result.notIncluded).toHaveLength(4);
    expect(sent("query_tasks")[0]).toMatchObject({ focus: "all", include_completed: false, paused_filter: "hide" });
  });

  it("searches title, notes, and tags locally", async () => {
    reply({
      query_tasks: page([
        task({ task_id: "a", title: "MILK run" }),
        task({ task_id: "b", title: "Shop", notes: "oat milk" }),
        task({ task_id: "c", title: "Shop", tags: [{ tag_id: "x", title: "Milk" }] }),
        task({ task_id: "d", title: "Shop" }),
      ]),
    });
    const { tasks } = await getTasks({ search: " milk " });
    expect(tasks.map((t) => t.taskId)).toEqual(["a", "b", "c"]);
    expect(sent("query_tasks")[0]).not.toHaveProperty("search");
  });

  it("reports a cut-off result, but not one of exactly 200", async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => task({ task_id: `t${i}` }));
    reply({ query_tasks: page(many(200)) });
    await expect(getTasks({})).resolves.toMatchObject({ truncated: false });
    reply({ query_tasks: page(many(201)) });
    const result = await getTasks({});
    expect(result.truncated).toBe(true);
    expect(result.tasks).toHaveLength(200);
  });

  it("warns about lists excluded from the view it reads", async () => {
    reply({ query_tasks: page([]) });
    const warning = async (scope: string) =>
      (await getTasks({ scope })).notIncluded?.find((n) => n.includes("excluded from"));
    for (const scope of ["focus:all", "focus:tomorrow", "focus:deadlines", "paused-tag:x"])
      expect(await warning(scope)).toContain("from All");
    expect(await warning("focus:later-today")).toContain("from Today");
    expect(await warning("focus:done")).toContain("from Done");
    for (const scope of ["focus:starred", "list:a", "smart-list:s"]) expect(await warning(scope)).toBeUndefined();
  });

  it("asks for the latest completions first", async () => {
    reply({ query_tasks: page([]) });
    await getTasks({ scope: "focus:done" });
    expect(sent("query_tasks")[0]).toMatchObject({ sort: { field: "completed", direction: "descending" } });
  });

  it("refuses an unknown scope before asking 2Do", async () => {
    for (const scope of ["today", "focus:overdue", "list:"])
      await expect(getTasks({ scope })).rejects.toThrow("Unknown scope");
    expect(runAppleScript).not.toHaveBeenCalled();
  });

  it("gets the items of a project", async () => {
    reply({ list_subtasks: { tasks: [task({ completed: true, completion_date: "2026-12-01" })] } });
    const { tasks } = await getTasks({ parentTaskId: "p1" });
    expect(tasks).toEqual([{ taskId: "t1", title: "Buy milk", list: "Inbox", completed: "2026-12-01" }]);
    expect(sent("list_subtasks")).toEqual([{ task_id: "p1", paused_filter: "include" }]);
  });

  it("cuts long notes and describes dates and repeats", async () => {
    reply({
      query_tasks: page([
        task({
          notes: "x".repeat(600),
          due_date: "2026-01-05",
          due_time: "09:00",
          recurrence: { frequency: "daily" },
          presentation: { is_overdue: true },
        }),
      ]),
    });
    const [t] = (await getTasks({ scope: "focus:deadlines" })).tasks;
    expect(t).toMatchObject({ due: "2026-01-05 09:00", overdue: true, repeats: "Daily" });
    expect(t.notes).toBe(`${"x".repeat(500)}… (cut)`);
  });
});

describe("create-task", () => {
  const inbox = { list: [{ list_id: "in", collection_id: "list:in", title: "Inbox" }] };

  it("creates in Inbox by default and returns the new ID", async () => {
    reply({ list_lists: inbox, create_task: { task: task({ task_id: "new" }) } });
    await expect(createTask({ title: " Buy milk " })).resolves.toMatchObject({ taskId: "new" });
    expect(sent("create_task")).toEqual([{ title: "Buy milk", priority: "none", starred: false, list_id: "in" }]);
  });

  it("sends dates, tags, action, and repeat", async () => {
    reply({ list_tags: { tags: [] }, create_task: { task: task() } });
    await createTask({
      title: "Pay rent",
      listId: "home",
      dueDate: "2027-01-04",
      dueTime: "09:00",
      tagIds: ["bills"],
      newTags: ["Flat"],
      action: { type: "url", value: "https://example.com" },
      repeat: { frequency: "monthly", ordinal: 1, weekday: "monday", endAfterCount: 12 },
    });
    expect(sent("create_task")[0]).toEqual({
      title: "Pay rent",
      priority: "none",
      starred: false,
      list_id: "home",
      due_date: "2027-01-04",
      due_time: "09:00",
      tag_update: { operation: "set", tag_ids: ["bills"], tag_names: ["Flat"] },
      action: { type: "url", value: "https://example.com" },
      recurrence: {
        frequency: "monthly",
        based_on: "due_date",
        ordinal: 1,
        weekday: "monday",
        end_rule: { type: "after_count", occurrence_count: 12 },
      },
    });
  });

  it("starts an undated repeat on the first day that fits it", async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 26, 15) }); // a Saturday
    reply({ create_task: { task: task() } });
    type Repeat = NonNullable<Parameters<typeof createTask>[0]["repeat"]>;
    const cases: [Repeat, string][] = [
      [{ frequency: "daily" }, "2026-12-26"],
      [{ frequency: "weekdays" }, "2026-12-28"],
      [{ frequency: "weekly" }, "2026-12-26"],
      [{ frequency: "weekly", weekdays: ["saturday"] }, "2026-12-26"],
      [{ frequency: "weekly", weekdays: ["sunday", "tuesday"] }, "2026-12-27"],
      [{ frequency: "monthly", ordinal: 1, weekday: "monday" }, "2027-01-04"],
      [{ frequency: "monthly", ordinal: -1, weekday: "thursday" }, "2026-12-31"],
      [{ frequency: "monthly", ordinal: 5, weekday: "monday" }, "2027-03-29"],
    ];
    for (const [repeat] of cases) await createTask({ title: "x", listId: "in", repeat });
    expect(sent("create_task").map((a) => a.start_date)).toEqual(cases.map(([, date]) => date));
    await createTask({ title: "x", listId: "in", dueDate: "2027-01-01", repeat: { frequency: "weekdays" } });
    expect(sent("create_task").at(-1)).not.toHaveProperty("start_date");
  });

  it("adds an item to a project", async () => {
    reply({ get_task: { task: task({ task_type: "project" }) }, create_task: { task: task() } });
    await createTask({ title: "Flights", parentTaskId: "p1", dueDate: "2027-01-04" });
    expect(sent("create_task")[0]).toMatchObject({ parent_task_id: "p1", due_date: "2027-01-04" });
    expect(sent("create_task")[0]).not.toHaveProperty("list_id");
  });

  it("refuses parents that 2Do would convert, and dates on checklist items", async () => {
    reply({ get_task: { task: task() } });
    await expect(createTask({ title: "x", parentTaskId: "t1" })).rejects.toThrow("isn't a project or checklist");
    await expect(createTask({ title: "x", parentTaskId: "t1", type: "project" })).rejects.toThrow("inside another");
    reply({ get_task: { task: task({ task_type: "checklist" }) } });
    await expect(createTask({ title: "x", parentTaskId: "t1", dueDate: "2027-01-04" })).rejects.toThrow(
      "Checklist items",
    );
  });

  it("confirms the title, destination, and details without creating anything", async () => {
    reply({ list_lists: inbox, list_tags: { tags: [{ tag_id: "bills", title: "Bills" }] } });
    await expect(
      confirmation({
        title: "Pay rent",
        startDate: "2027-01-04",
        tagIds: ["bills"],
        newTags: ["bills", "Flat"],
        action: { type: "url", value: "https://example.com" },
        repeat: { frequency: "monthly", ordinal: 1, weekday: "monday" },
      }),
    ).resolves.toEqual({
      message: 'Add the task "Pay rent" to the list "Inbox"?',
      info: [
        { name: "Start", value: "2027-01-04" },
        { name: "Repeats", value: "Monthly on the 1st Mon" },
        { name: "Tags", value: "Bills" },
        { name: "New Tags", value: "Flat" },
        { name: "Link", value: "https://example.com" },
      ],
    });
    reply({ get_task: { task: task({ title: "Trip", task_type: "project" }) } });
    await expect(confirmation({ title: "Flights", parentTaskId: "p1" })).resolves.toEqual({
      message: 'Add the item "Flights" to the project "Trip"?',
      info: [],
    });
    expect(sent("create_task")).toEqual([]);
  });

  it("refuses an unknown list instead of asking about it", async () => {
    reply({ list_lists: inbox });
    await expect(confirmation({ title: "x", listId: "nope" })).rejects.toThrow("No list with that listId");
  });

  it("refuses bad input before asking 2Do", async () => {
    const bad: [Partial<Parameters<typeof createTask>[0]>, string][] = [
      [{ title: " " }, "title"],
      [{ dueDate: "2027-02-30" }, "real date"],
      [{ dueDate: "2027-01-04T09:00:00Z" }, "real date"],
      [{ dueDate: "2027-01-04", dueTime: "9am" }, "HH:mm"],
      [{ startTime: "09:00" }, "needs a Start date"],
      [{ action: { type: "url", value: "example" } }, "full link"],
      [{ repeat: { frequency: "custom", unit: "day" } }, "interval"],
      [{ repeat: { frequency: "custom", interval: 3 } }, "unit"],
      [{ repeat: { frequency: "monthly", ordinal: 2 } }, "both"],
      [{ repeat: { frequency: "daily", endAfterCount: 100 } }, "count"],
      [{ repeat: { frequency: "daily", endAfterCount: 2, endDate: "2027-01-04" } }, "not both"],
    ];
    for (const [input, message] of bad) {
      await expect(createTask({ title: "x", ...input })).rejects.toThrow(message);
      await expect(confirmation({ title: "x", ...input })).rejects.toThrow(message);
    }
    expect(runAppleScript).not.toHaveBeenCalled();
  });
});
