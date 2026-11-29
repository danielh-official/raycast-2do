import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  actionURL,
  actionValueError,
  applyCancelMark,
  CancelPrefs,
  cancelTask,
  clearCancelMark,
  completeParent,
  dateFields,
  deadlineSections,
  hasStarted,
  inCancelList,
  isCancelled,
  newTaskValues,
  recurrenceArgs,
  reopenTask,
  repeatRule,
  repeatValueError,
  repeatValues,
  saveTask,
  paceSummary,
  projectPace,
  scopeArgs,
  startsLater,
  sortByCompletionDateDesc,
  sortByStartThenDue,
  tagOptions,
  Task,
  taskLinks,
  taskToValues,
  toDate,
  twoDo,
  ymdTomorrow,
} from "../extension/src/2do";

const { runAppleScript } = vi.hoisted(() => ({ runAppleScript: vi.fn() }));
vi.mock("@raycast/utils", () => ({ runAppleScript }));
// Same check as Raycast's runtime: full-day dates carry exactly 1 millisecond.
vi.mock("@raycast/api", () => ({
  Form: {
    DatePicker: {
      isFullDay: (d?: Date | null) => !!d && d.getMilliseconds() === 1,
    },
  },
}));

const fullDay = (y: number, m: number, d: number) =>
  new Date(y, m, d, 0, 0, 0, 1);

// The 2Do commands sent so far, as [command, args] with args decoded from JSON.
const sent = () =>
  runAppleScript.mock.calls.map(([, [command, args]]) => [
    command,
    JSON.parse(args),
  ]);

const task: Task = {
  task_id: "t1",
  title: "Call mom",
  notes: "about Sunday",
  list_id: "inbox",
  list_title: "Inbox",
  completed: false,
  starred: true,
  priority: "high",
  start_date: "2026-10-25",
  start_time: "12:00",
  due_date: "2026-10-25",
  tags: [{ tag_id: "tag1", title: "Family" }],
  task_type: "normal",
  action: { type: "none" },
  presentation: { is_overdue: false },
};

beforeEach(() => {
  runAppleScript.mockReset().mockResolvedValue("{}");
});

describe("twoDo", () => {
  it("runs the command as JXA with JSON arguments and parses the result", async () => {
    runAppleScript.mockResolvedValue('{"list":[{"list_id":"a"}]}');
    await expect(
      twoDo("list_lists", { include_archived: true }),
    ).resolves.toEqual({ list: [{ list_id: "a" }] });
    const [script, args, options] = runAppleScript.mock.calls[0];
    expect(script).toContain('Application("2Do")');
    expect(args).toEqual(["list_lists", '{"include_archived":true}']);
    expect(options).toEqual({ language: "JavaScript" });
  });

  it("says to update 2Do when its automation is missing, or to install it", async () => {
    runAppleScript.mockRejectedValue(
      new Error("Error: Error: Message not understood. (-1708)"),
    );
    await expect(twoDo("query_tasks")).rejects.toThrow(
      "Update 2Do to the latest version",
    );
    runAppleScript.mockRejectedValue(
      new Error("Error: Application can't be found. (-2700)"),
    );
    await expect(twoDo("query_tasks")).rejects.toThrow("2Do isn't installed");
  });

  it("passes 2Do errors through", async () => {
    runAppleScript.mockRejectedValue(
      new Error("not_found: Task 'x' was not found."),
    );
    await expect(twoDo("get_task", { task_id: "x" })).rejects.toThrow(
      "not_found",
    );
  });
});

describe("dateFields", () => {
  it("sends date and time for a timed date", () => {
    expect(dateFields("due", new Date(2026, 9, 5, 9, 30), false)).toEqual({
      due_date: "2026-10-05",
      due_time: "09:30",
    });
  });

  it("sends only the date for a full-day pick", () => {
    expect(dateFields("start", fullDay(2026, 9, 5), false)).toEqual({
      start_date: "2026-10-05",
    });
  });

  it("keeps a time of exactly midnight", () => {
    expect(dateFields("due", new Date(2026, 9, 5), false)).toEqual({
      due_date: "2026-10-05",
      due_time: "00:00",
    });
  });

  it("omits empty dates when creating and clears them when editing", () => {
    expect(dateFields("due", null, false)).toEqual({});
    expect(dateFields("due", null, true)).toEqual({
      due_date: null,
      due_time: null,
    });
  });

  it("clears an old time when an edited date becomes full-day", () => {
    expect(dateFields("due", fullDay(2026, 9, 5), true)).toEqual({
      due_date: "2026-10-05",
      due_time: null,
    });
  });
});

describe("toDate", () => {
  it("round-trips 2Do dates through dateFields", () => {
    expect(toDate()).toBeNull();
    expect(dateFields("due", toDate("2026-10-25", "14:00"), false)).toEqual({
      due_date: "2026-10-25",
      due_time: "14:00",
    });
    expect(dateFields("due", toDate("2026-10-25"), false)).toEqual({
      due_date: "2026-10-25",
    });
  });
});

describe("saveTask", () => {
  const values = { ...taskToValues(task), notes: "", start: null, tag_ids: [] };

  it("creates a task, leaving out empty notes, dates, and tags", async () => {
    await saveTask(values);
    expect(sent()).toEqual([
      [
        "create_task",
        {
          title: "Call mom",
          priority: "high",
          starred: true,
          due_date: "2026-10-25",
          list_id: "inbox",
        },
      ],
    ]);
  });

  it("sends tags when creating with tags", async () => {
    await saveTask({ ...values, tag_ids: ["tag1"] });
    expect(sent()[0][1].tag_update).toEqual({
      operation: "set",
      tag_ids: ["tag1"],
    });
  });

  it("creates only new tag names, trimmed and without blanks or repeats", async () => {
    await saveTask({ ...values, new_tags: " Errands, ,home, Home ,Errands" });
    expect(sent()[0]).toEqual(["list_tags", {}]);
    expect(sent()[1][1].tag_update).toEqual({
      operation: "set",
      tag_ids: [],
      tag_names: ["Errands", "home"],
    });
    await saveTask({ ...values, new_tags: " , " });
    expect(sent()[2][1]).not.toHaveProperty("tag_update");
  });

  it("uses an existing tag for a New Tags name instead of creating it", async () => {
    runAppleScript.mockImplementation(
      async (_script: string, [command]: string[]) =>
        command === "list_tags"
          ? '{"tags":[{"tag_id":"tag2","title":"Errands"}]}'
          : "{}",
    );
    await saveTask({
      ...values,
      tag_ids: ["tag2"],
      new_tags: "errands , Calls",
    });
    expect(sent()[1][1].tag_update).toEqual({
      operation: "set",
      tag_ids: ["tag2"],
      tag_names: ["Calls"],
    });
    // The task's own tag counts as existing even when list_tags leaves it out.
    await saveTask(
      { ...taskToValues(task), tag_ids: [], new_tags: "FAMILY, Errands" },
      task,
    );
    expect(sent()[3][1].tag_update).toEqual({
      operation: "set",
      tag_ids: ["tag1", "tag2"],
    });
  });

  it("sets the action when creating, trimming its value", async () => {
    await saveTask({
      ...values,
      action_type: "mail",
      action_value: " a@example.com ",
    });
    expect(sent()[0][1].action).toEqual({
      type: "mail",
      value: "a@example.com",
    });
  });

  it("updates a task, clearing removed fields", async () => {
    await saveTask(values, task);
    expect(sent()).toEqual([
      [
        "update_task",
        {
          task_id: "t1",
          title: "Call mom",
          priority: "high",
          starred: true,
          start_date: null,
          start_time: null,
          due_date: "2026-10-25",
          due_time: null,
          notes: "",
          tag_update: { operation: "set", tag_ids: [] },
        },
      ],
    ]);
  });

  it("keeps an unchanged task's values when editing", async () => {
    await saveTask(taskToValues(task), task);
    expect(sent()[0][1]).toMatchObject({
      start_date: "2026-10-25",
      start_time: "12:00",
      notes: "about Sunday",
      tag_update: { operation: "set", tag_ids: ["tag1"] },
    });
  });

  it("sets, changes, and clears the action only when it changed", async () => {
    const linked = {
      ...task,
      action: { type: "url", value: "https://a.test" },
    };
    await saveTask(taskToValues(linked), linked);
    expect(sent()[0][1]).not.toHaveProperty("action");
    await saveTask(
      { ...taskToValues(task), action_type: "call", action_value: "555-0100" },
      task,
    );
    expect(sent()[1][1].action).toEqual({ type: "call", value: "555-0100" });
    await saveTask(
      { ...taskToValues(linked), action_value: "https://b.test" },
      linked,
    );
    expect(sent()[2][1].action).toEqual({
      type: "url",
      value: "https://b.test",
    });
    await saveTask(
      { ...taskToValues(linked), action_type: "none", action_value: undefined },
      linked,
    );
    expect(sent()[3][1].action).toEqual({ type: "none" });
  });

  it("leaves an unknown action type alone", async () => {
    const future = { ...task, action: { type: "shortcut", value: "Run" } };
    expect(taskToValues(future).action_type).toBeUndefined();
    await saveTask(taskToValues(future), future);
    expect(sent()[0][1]).not.toHaveProperty("action");
  });

  it("creates a task inside a project or checklist instead of the list", async () => {
    await saveTask({ ...values, parent_id: "p1" });
    expect(sent()[0][1]).toMatchObject({ parent_task_id: "p1" });
    expect(sent()[0][1]).not.toHaveProperty("list_id");
  });

  it("creates a project or checklist in the list, never inside another", async () => {
    await saveTask({ ...values, task_type: "checklist", parent_id: "p1" });
    expect(sent()[0][1]).toMatchObject({
      task_type: "checklist",
      list_id: "inbox",
    });
    expect(sent()[0][1]).not.toHaveProperty("parent_task_id");
    runAppleScript.mockClear();
    await saveTask({ ...values, task_type: "normal" });
    expect(sent()[0][1]).not.toHaveProperty("task_type");
  });

  it("moves an edited task into a project or checklist, rather than to the list", async () => {
    await saveTask(
      { ...taskToValues(task), list_id: "work", parent_id: "p1" },
      task,
    );
    expect(
      sent().map(([command, args]) => [
        command,
        args.parent_task_id ?? args.list_id,
      ]),
    ).toEqual([
      ["update_task", undefined],
      ["move_task", "p1"],
    ]);
  });

  it("leaves an item in its project when the parent is unchanged, and moves it out or to another", async () => {
    await saveTask({ ...taskToValues(task), parent_id: "p1" }, task, "p1");
    expect(sent().map(([command]) => command)).toEqual(["update_task"]);
    runAppleScript.mockClear();
    await saveTask({ ...taskToValues(task), parent_id: "" }, task, "p1");
    expect(sent()[1]).toEqual([
      "move_task",
      { task_id: "t1", list_id: "inbox" },
    ]);
    runAppleScript.mockClear();
    await saveTask({ ...taskToValues(task), parent_id: "p2" }, task, "p1");
    expect(sent()[1]).toEqual([
      "move_task",
      { task_id: "t1", parent_task_id: "p2" },
    ]);
  });

  it("moves the task when its list changed", async () => {
    await saveTask({ ...values, list_id: "work" }, task);
    expect(sent().map(([command]) => command)).toEqual([
      "update_task",
      "move_task",
    ]);
    expect(sent()[1][1]).toEqual({ task_id: "t1", list_id: "work" });
  });
});

describe("newTaskValues", () => {
  it("omits list_id on initial render so storeValue restores it, and clears all other fields", () => {
    const empty = newTaskValues();
    expect(empty).not.toHaveProperty("list_id");
    expect(empty).toMatchObject({
      title: "",
      notes: "",
      start: null,
      due: null,
      priority: "none",
      starred: false,
      tag_ids: [],
      new_tags: "",
      action_type: "none",
      action_value: "",
      parent_id: "",
      task_type: "normal",
      is_repeating: false,
      repeat: "daily",
      repeat_end: "never",
      repeat_until: null,
    });
  });

  it("keeps the chosen list when resetting after saving", () => {
    expect(newTaskValues("work")).toMatchObject({
      list_id: "work",
      title: "",
      notes: "",
      parent_id: "",
      tag_ids: [],
      new_tags: "",
      action_type: "none",
      action_value: "",
      task_type: "normal",
      is_repeating: false,
    });
  });
});

describe("taskLinks", () => {
  it("puts the link action first, then links in the notes, without duplicates", () => {
    const notes =
      "See https://b.test/x and x-apple-health://Meds.\n- https://a.test\n(https://c.test/y)";
    expect(
      taskLinks({
        ...task,
        notes,
        action: { type: "url", value: "https://a.test" },
      }),
    ).toEqual([
      "https://a.test",
      "https://b.test/x",
      "x-apple-health://Meds",
      "https://c.test/y",
    ]);
  });

  it("keeps balanced parentheses and finds no links in plain notes", () => {
    expect(
      taskLinks({ ...task, notes: "https://en.wikipedia.org/wiki/Foo_(bar)." }),
    ).toEqual(["https://en.wikipedia.org/wiki/Foo_(bar)"]);
    expect(taskLinks(task)).toEqual([]);
  });
});

describe("actionURL", () => {
  it("builds the URL that runs each action type", () => {
    expect(actionURL({ type: "url", value: "https://a.test" })).toBe(
      "https://a.test",
    );
    expect(actionURL({ type: "call", value: "+1 (555) 010-0" })).toBe(
      "tel:+15550100",
    );
    expect(actionURL({ type: "message", value: "555-0100" })).toBe(
      "sms:5550100",
    );
    expect(actionURL({ type: "mail", value: "a@example.com" })).toBe(
      "mailto:a@example.com",
    );
    expect(actionURL({ type: "visit", value: "1 Main St, Town" })).toBe(
      "maps://?q=1%20Main%20St%2C%20Town",
    );
    expect(actionURL({ type: "google", value: "a&b" })).toBe(
      "https://www.google.com/search?q=a%26b",
    );
  });

  it("has nothing to run for no action or an unknown type", () => {
    expect(actionURL({ type: "none" })).toBeUndefined();
    expect(actionURL({ type: "shortcut", value: "Run" })).toBeUndefined();
  });
});

describe("actionValueError", () => {
  it("requires a value for every type but none, and a full link for url", () => {
    expect(actionValueError("none", "")).toBeUndefined();
    expect(actionValueError(undefined, "")).toBeUndefined();
    expect(actionValueError("call", "  ")).toBe("Required");
    expect(actionValueError("url", "example.com")).toMatch("full link");
    expect(actionValueError("url", "x-apple-health://Meds")).toBeUndefined();
    expect(actionValueError("google", "anything")).toBeUndefined();
  });
});

describe("hasStarted", () => {
  const at = new Date(2026, 10, 6, 15, 0);
  it("counts tasks without a start time, or with one that has passed, as started", () => {
    expect(
      hasStarted(
        { ...task, start_date: "2026-11-06", start_time: undefined },
        at,
      ),
    ).toBe(true);
    expect(
      hasStarted(
        { ...task, start_date: "2026-11-06", start_time: "15:00" },
        at,
      ),
    ).toBe(true);
    expect(
      hasStarted(
        { ...task, start_date: "2026-11-05", start_time: "20:00" },
        at,
      ),
    ).toBe(true);
  });

  it("leaves tasks starting later for Later Today", () => {
    expect(
      hasStarted(
        { ...task, start_date: "2026-11-06", start_time: "17:00" },
        at,
      ),
    ).toBe(false);
  });
});

describe("cancelTask", () => {
  const prefs: CancelPrefs = {
    cancelBehavior: "complete-and-tag",
    cancelTag: "Cancelled",
    cancelList: "",
  };
  const repeating = { ...task, recurrence: { frequency: "daily" } };
  // A fake 2Do: completing a repeating task leaves it open and adds a completed copy, as 2Do does.
  // A search within the task's list finds an older copy from a previous day, plus the new copy once
  // completed (and `extraCopies`, finished elsewhere meanwhile). Like 2Do, a search with no list finds nothing.
  let isRepeatingRun = false;
  let completedRun = false;
  let extraCopies: string[] = [];
  let failCommand = "";
  beforeEach(() => {
    runAppleScript.mockImplementation(
      async (_script: string, [command, json]: string[]) => {
        const args = JSON.parse(json);
        if (command === failCommand) throw new Error(`${command} failed`);
        if (command === "list_tags")
          return JSON.stringify({
            tags: [{ tag_id: "c1", title: "Cancelled" }],
          });
        if (command === "list_lists")
          return JSON.stringify({
            list: [{ list_id: "l9", title: "Graveyard" }],
          });
        if (command === "complete_task") {
          completedRun = true;
          return JSON.stringify({
            task: {
              ...task,
              task_id: args.task_id,
              completed: !isRepeatingRun,
            },
          });
        }
        if (command === "query_tasks")
          return JSON.stringify({
            tasks:
              args.list_id !== task.list_id
                ? []
                : [
                    { ...task, completed: false },
                    {
                      ...task,
                      task_id: "old",
                      completed: true,
                      completion_date: "2026-11-05T10:00:00Z",
                    },
                    ...(completedRun ? ["copy", ...extraCopies] : []).map(
                      (id) => ({
                        ...task,
                        task_id: id,
                        completed: true,
                        completion_date: "2026-11-06T10:00:00Z",
                      }),
                    ),
                  ],
          });
        return "{}";
      },
    );
  });
  afterEach(() => {
    isRepeatingRun = completedRun = false;
    extraCopies = [];
    failCommand = "";
  });

  it("completes the task, then tags it", async () => {
    await cancelTask(task, prefs);
    expect(sent()).toEqual([
      ["list_tags", {}],
      ["complete_task", { task_id: "t1" }],
      [
        "update_task",
        { task_id: "t1", tag_update: { operation: "append", tag_ids: ["c1"] } },
      ],
    ]);
  });

  it("tags only this occurrence's completed copy of a repeating task, leaving the next one clean", async () => {
    isRepeatingRun = true;
    await cancelTask(repeating, prefs);
    expect(sent().map(([command]) => command)).toEqual([
      "list_tags",
      "query_tasks",
      "complete_task",
      "query_tasks",
      "update_task",
    ]);
    expect(sent()[4][1]).toEqual({
      task_id: "copy",
      tag_update: { operation: "append", tag_ids: ["c1"] },
    });
  });

  it("only tags with Tag Only, matching the tag title case-insensitively", async () => {
    await cancelTask(task, {
      ...prefs,
      cancelBehavior: "tag",
      cancelTag: " cancelled ",
    });
    expect(sent().map(([command]) => command)).toEqual([
      "list_tags",
      "update_task",
    ]);
  });

  it("completes, then moves the completed occurrence to the cancel list", async () => {
    await cancelTask(task, {
      ...prefs,
      cancelBehavior: "move",
      cancelList: "graveyard",
    });
    expect(sent()).toEqual([
      ["list_lists", {}],
      ["complete_task", { task_id: "t1" }],
      ["move_task", { task_id: "t1", list_id: "l9" }],
    ]);
    runAppleScript.mockClear();
    isRepeatingRun = true;
    completedRun = false;
    await cancelTask(repeating, {
      ...prefs,
      cancelBehavior: "move",
      cancelList: "graveyard",
    });
    expect(sent().at(-1)).toEqual([
      "move_task",
      { task_id: "copy", list_id: "l9" },
    ]);
  });

  it("deletes with Delete, or for a repeating task deletes only this occurrence", async () => {
    await cancelTask(task, { ...prefs, cancelBehavior: "delete" });
    expect(sent()).toEqual([["delete_task", { task_id: "t1" }]]);
    runAppleScript.mockClear();
    isRepeatingRun = true;
    await cancelTask(repeating, { ...prefs, cancelBehavior: "delete" });
    expect(sent().map(([command]) => command)).toEqual([
      "query_tasks",
      "complete_task",
      "query_tasks",
      "delete_task",
    ]);
    expect(sent().at(-1)).toEqual(["delete_task", { task_id: "copy" }]);
  });

  it("changes nothing more when another same-title task finished meanwhile", async () => {
    isRepeatingRun = true;
    extraCopies = ["other"];
    await expect(cancelTask(repeating, prefs)).rejects.toThrow(
      "couldn't tell which completed task it is",
    );
    expect(sent().at(-1)?.[0]).toBe("query_tasks");
  });

  it("says how to finish without completing again when a step after completing fails", async () => {
    failCommand = "update_task";
    await expect(cancelTask(task, prefs)).rejects.toThrow(
      "use Mark as Cancelled Instead on it in Done",
    );
  });

  it("names the preference when the list is missing, without changing the task", async () => {
    await expect(
      cancelTask(task, {
        ...prefs,
        cancelBehavior: "move",
        cancelList: "Nope",
      }),
    ).rejects.toThrow('No 2Do list named "Nope"');
    await expect(
      cancelTask(task, { ...prefs, cancelBehavior: "move" }),
    ).rejects.toThrow("Set the Cancel List preference");
    expect(sent().map(([command]) => command)).toEqual(["list_lists"]);
  });

  it("asks for the cancel tag to be added or changed when it's missing, without changing the task", async () => {
    await expect(
      cancelTask(task, { ...prefs, cancelTag: "Dropped" }),
    ).rejects.toThrow(
      'No 2Do tag named "Dropped". Add it in 2Do, or set Cancel Tag in the extension\'s settings',
    );
    expect(sent().map(([command]) => command)).toEqual(["list_tags"]);
  });
});

describe("completeParent", () => {
  const prefs: CancelPrefs = {
    cancelBehavior: "complete-and-tag",
    cancelTag: "Cancelled",
    cancelList: "",
  };
  const project = { ...task, task_id: "p1", task_type: "project" as const };
  beforeEach(() => {
    runAppleScript.mockImplementation(
      async (_script: string, [command, json]: string[]) => {
        const args = JSON.parse(json);
        if (command === "list_subtasks")
          return JSON.stringify({
            tasks: [
              { ...task, task_id: "i1", completed: false },
              { ...task, task_id: "i2", completed: true },
            ],
          });
        if (command === "list_tags")
          return JSON.stringify({
            tags: [{ tag_id: "c1", title: "Cancelled" }],
          });
        if (command === "complete_task")
          return JSON.stringify({
            task: { ...task, task_id: args.task_id, completed: true },
          });
        return "{}";
      },
    );
  });

  it("completes the parent, which completes its items", async () => {
    await completeParent(project, false, prefs);
    expect(sent()).toEqual([["complete_task", { task_id: "p1" }]]);
  });

  it("cancels only the open items first, then completes the parent", async () => {
    await completeParent(project, true, prefs);
    expect(
      sent().map(([command, args]) => `${command}:${args.task_id ?? ""}`),
    ).toEqual([
      "list_subtasks:p1",
      "list_tags:",
      "complete_task:i1",
      "update_task:i1",
      "complete_task:p1",
    ]);
  });
});

describe("isCancelled", () => {
  it("is a completed task carrying the cancel tag", () => {
    const prefs: CancelPrefs = {
      cancelBehavior: "complete-and-tag",
      cancelTag: "cancelled",
      cancelList: "",
    };
    const tagged = { ...task, tags: [{ tag_id: "c1", title: "Cancelled" }] };
    expect(isCancelled({ ...tagged, completed: true }, prefs)).toBe(true);
    expect(isCancelled(tagged, prefs)).toBe(false);
    expect(isCancelled({ ...task, completed: true }, prefs)).toBe(false);
  });

  it("is a completed task in the Cancel List, when cancelling moves tasks there", () => {
    const prefs: CancelPrefs = {
      cancelBehavior: "move",
      cancelTag: "Cancelled",
      cancelList: "graveyard",
    };
    const moved = { ...task, list_title: "Graveyard", completed: true };
    expect(isCancelled(moved, prefs)).toBe(true);
    expect(inCancelList(moved, prefs)).toBe(true);
    expect(isCancelled({ ...moved, completed: false }, prefs)).toBe(false);
    expect(
      inCancelList(moved, { ...prefs, cancelBehavior: "complete-and-tag" }),
    ).toBe(false);
  });
});

describe("reopenTask", () => {
  const prefs: CancelPrefs = {
    cancelBehavior: "complete-and-tag",
    cancelTag: "cancelled",
    cancelList: "",
  };

  it("marks the task not done and removes the cancel tag", async () => {
    const cancelled = {
      ...task,
      completed: true,
      tags: [...task.tags, { tag_id: "c1", title: "Cancelled" }],
    };
    await reopenTask(cancelled, prefs);
    expect(sent()).toEqual([
      ["uncomplete_task", { task_id: "t1" }],
      [
        "update_task",
        { task_id: "t1", tag_update: { operation: "remove", tag_ids: ["c1"] } },
      ],
    ]);
  });

  it("only marks a task without the cancel tag not done", async () => {
    await reopenTask({ ...task, completed: true }, prefs);
    expect(sent()).toEqual([["uncomplete_task", { task_id: "t1" }]]);
  });

  it("moves it to the chosen list", async () => {
    await reopenTask({ ...task, completed: true }, prefs, "home");
    expect(sent()[1]).toEqual([
      "move_task",
      { task_id: "t1", list_id: "home" },
    ]);
  });
});

describe("applyCancelMark", () => {
  const prefs: CancelPrefs = {
    cancelBehavior: "complete-and-tag",
    cancelTag: "Cancelled",
    cancelList: "",
  };
  const done = { ...task, completed: true };

  it("tags an already-completed task without completing again", async () => {
    runAppleScript.mockResolvedValue(
      JSON.stringify({ tags: [{ tag_id: "c1", title: "Cancelled" }] }),
    );
    await applyCancelMark(done, prefs);
    expect(sent()).toEqual([
      ["list_tags", {}],
      [
        "update_task",
        { task_id: "t1", tag_update: { operation: "append", tag_ids: ["c1"] } },
      ],
    ]);
  });

  it("moves an already-completed task to the cancel list", async () => {
    runAppleScript.mockResolvedValue(
      JSON.stringify({ list: [{ list_id: "l9", title: "Graveyard" }] }),
    );
    await applyCancelMark(done, {
      ...prefs,
      cancelBehavior: "move",
      cancelList: "graveyard",
    });
    expect(sent()).toEqual([
      ["list_lists", {}],
      ["move_task", { task_id: "t1", list_id: "l9" }],
    ]);
  });

  it("rejects Delete, which has no cancelled mark", async () => {
    await expect(
      applyCancelMark(done, { ...prefs, cancelBehavior: "delete" }),
    ).rejects.toThrow("Delete");
    expect(runAppleScript).not.toHaveBeenCalled();
  });
});

describe("clearCancelMark", () => {
  const prefs: CancelPrefs = {
    cancelBehavior: "complete-and-tag",
    cancelTag: "cancelled",
    cancelList: "",
  };

  it("removes the cancel tag without uncompleting", async () => {
    const cancelled = {
      ...task,
      completed: true,
      tags: [...task.tags, { tag_id: "c1", title: "Cancelled" }],
    };
    await clearCancelMark(cancelled, prefs);
    expect(sent()).toEqual([
      [
        "update_task",
        { task_id: "t1", tag_update: { operation: "remove", tag_ids: ["c1"] } },
      ],
    ]);
  });

  it("moves out of the cancel list when given a destination", async () => {
    await clearCancelMark({ ...task, completed: true }, prefs, "home");
    expect(sent()).toEqual([["move_task", { task_id: "t1", list_id: "home" }]]);
  });
});

describe("scopeArgs", () => {
  it("maps dropdown values to query_tasks targets", () => {
    expect(scopeArgs("focus:today")).toEqual({
      focus: "today",
      include_completed: false,
      paused_filter: "hide",
    });
    expect(scopeArgs("focus:done")).toEqual({
      focus: "done",
      include_completed: true,
      paused_filter: "hide",
    });
    expect(scopeArgs("list:abc")).toEqual({
      list_id: "abc",
      include_completed: false,
      paused_filter: "hide",
    });
    expect(scopeArgs("smart-list:xyz")).toEqual({
      smart_list_id: "xyz",
      include_completed: false,
      paused_filter: "hide",
    });
  });

  it("maps Now and Later Today to Today's focus", () => {
    expect(scopeArgs("focus:now")).toEqual({
      focus: "today",
      include_completed: false,
      paused_filter: "hide",
    });
    expect(scopeArgs("focus:later-today")).toEqual({
      focus: "today",
      include_completed: false,
      paused_filter: "hide",
    });
  });

  it("maps Tomorrow to an all-focus start window for local tomorrow", () => {
    const day = ymdTomorrow();
    expect(scopeArgs("focus:tomorrow")).toEqual({
      focus: "all",
      include_completed: false,
      paused_filter: "hide",
      start_on_or_after: day,
      start_on_or_before: day,
    });
  });

  it("maps Deadlines and paused tags", () => {
    expect(scopeArgs("focus:deadlines")).toEqual({
      focus: "all",
      include_completed: false,
      paused_filter: "hide",
      due_on_or_before: "9999-12-31",
    });
    expect(scopeArgs("focus:deadlines-not-later")).toEqual(
      scopeArgs("focus:deadlines"),
    );
    expect(scopeArgs("paused-tag:someday")).toEqual({
      focus: "all",
      include_completed: false,
      paused_filter: "only",
    });
  });
});

describe("projectPace", () => {
  const now = new Date(2026, 10, 28, 15, 0);
  const parent = { due_date: "2026-12-04", start_date: "2026-11-24" } as Task;
  const item = (completed: boolean, completion_date?: string) =>
    ({ completed, completion_date }) as Task;
  const items = (done: number, left: number, doneToday = 0) => [
    ...Array.from({ length: done - doneToday }, () =>
      item(true, "2026-11-25T12:00:00.000Z"),
    ),
    ...Array.from({ length: doneToday }, () =>
      item(true, new Date(2026, 10, 28, 9).toISOString()),
    ),
    ...Array.from({ length: left }, () => item(false)),
  ];

  it("is on pace when the average rate finishes by the due date", () => {
    // 5 done over 5 days (Nov 24-28) = 1/day; 4 left finishes Dec 1, before Dec 4.
    expect(projectPace(parent, items(5, 4), now)).toEqual({
      perDay: 1,
      finishBy: "2026-12-01",
      onPace: true,
      neededToday: 1,
      aheadDays: 3,
      due: "2026-12-04",
    });
  });

  it("counts the whole days of slack when ahead, none when on the line or off pace", () => {
    // 1/day, 4 left finishes Dec 1; the due date is 3 days later.
    expect(paceSummary(projectPace(parent, items(5, 4), now)!)).toContain(
      "ahead by 3 days of ",
    );
    expect(
      projectPace({ ...parent, due_date: "2026-12-01" }, items(5, 4), now)
        ?.aheadDays,
    ).toBe(0);
    expect(
      paceSummary(
        projectPace({ ...parent, due_date: "2026-12-02" }, items(5, 4), now)!,
      ),
    ).toContain("ahead by 1 day of ");
    expect(projectPace(parent, items(1, 20), now)?.aheadDays).toBe(0);
  });

  it("counts what's needed today to finish by the due date when off pace", () => {
    // 1 done over 5 days = 0.2/day; 20 left takes 100 days. 7 days left (Nov 28-Dec 4): 3 today.
    const pace = projectPace(parent, items(1, 20), now);
    expect(pace).toMatchObject({ perDay: 0.2, onPace: false, neededToday: 3 });
    expect(pace?.finishBy).toBe("2027-03-07");
  });

  it("subtracts items already done today", () => {
    // 21 to go at the start of today over 7 days = 3; 2 done today leaves 1.
    expect(projectPace(parent, items(3, 19, 2), now)?.neededToday).toBe(1);
  });

  it("needs everything left once past due, and has no finish date with nothing done", () => {
    const pace = projectPace(
      { ...parent, due_date: "2026-11-27" },
      items(0, 4),
      now,
    );
    expect(pace).toMatchObject({
      perDay: 0,
      finishBy: undefined,
      onPace: false,
      neededToday: 4,
    });
  });

  it("falls back to the creation date and skips undated or finished parents", () => {
    const created = {
      due_date: "2026-12-04",
      creation_date: new Date(2026, 10, 27, 10).toISOString(),
    } as Task;
    expect(projectPace(created, items(2, 2), now)?.perDay).toBe(1);
    expect(projectPace({} as Task, items(1, 1), now)).toBeUndefined();
    expect(projectPace(parent, items(2, 0), now)).toBeUndefined();
  });

  it("summarizes rate, finish date and verdict", () => {
    expect(paceSummary(projectPace(parent, items(5, 4), now)!)).toMatch(
      /^1\/day · finishes .+ · ahead by 3 days of .+$/,
    );
    expect(paceSummary(projectPace(parent, items(1, 20), now)!)).toMatch(
      /^0\.2\/day · finishes .+ · do 3 today to finish by .+$/,
    );
  });
});

describe("startsLater", () => {
  it("is true for a start after today or a start time still ahead today", () => {
    const now = new Date(2026, 10, 28, 15, 0);
    expect(startsLater({ start_date: "2026-11-29" } as Task, now)).toBe(true);
    expect(
      startsLater(
        { start_date: "2026-11-28", start_time: "17:00" } as Task,
        now,
      ),
    ).toBe(true);
    expect(
      startsLater(
        { start_date: "2026-11-28", start_time: "10:00" } as Task,
        now,
      ),
    ).toBe(false);
    expect(startsLater({ start_date: "2026-11-28" } as Task, now)).toBe(false);
    expect(
      startsLater(
        { start_date: "2026-11-01", start_time: "17:00" } as Task,
        now,
      ),
    ).toBe(false);
    expect(startsLater({} as Task, now)).toBe(false);
  });
});

describe("sortByStartThenDue", () => {
  it("sorts by start, falls back to due, times before full-day, undated last", () => {
    const row = (
      task_id: string,
      dates: {
        start_date?: string;
        start_time?: string;
        due_date?: string;
        due_time?: string;
      },
    ): Task => ({
      ...task,
      task_id,
      start_date: undefined,
      start_time: undefined,
      due_date: undefined,
      ...dates,
    });
    const sorted = sortByStartThenDue([
      row("undated", {}),
      row("due-later", { due_date: "2026-11-20" }),
      row("start-full", { start_date: "2026-11-07" }),
      row("start-9am", { start_date: "2026-11-07", start_time: "09:00" }),
      row("due-only", { due_date: "2026-11-06" }),
    ]);
    expect(sorted.map((t) => t.task_id)).toEqual([
      "due-only",
      "start-9am",
      "start-full",
      "due-later",
      "undated",
    ]);
  });
});

describe("deadlineSections", () => {
  it("puts overdue first; each section by due date, timed before full-day on the same day", () => {
    const due = (
      task_id: string,
      due_date: string,
      due_time?: string,
      is_overdue = false,
    ): Task => ({
      ...task,
      task_id,
      start_date: undefined,
      start_time: undefined,
      due_date,
      due_time,
      presentation: { is_overdue },
    });
    const sections = deadlineSections([
      due("later", "2026-11-20"),
      due("old", "2026-11-01", undefined, true),
      due("today", "2026-11-07"),
      due("today 9am", "2026-11-07", "09:00"),
      due("older", "2026-10-15", "18:00", true),
    ]);
    expect(
      sections.map(([title, tasks]) => [title, tasks.map((t) => t.task_id)]),
    ).toEqual([
      ["Overdue", ["older", "old"]],
      ["Upcoming", ["today 9am", "today", "later"]],
    ]);
  });
});

describe("sortByCompletionDateDesc", () => {
  it("sorts newest completions first; missing completion_date last", () => {
    const done = (task_id: string, completion_date?: string): Task => ({
      ...task,
      task_id,
      completed: true,
      completion_date,
    });
    const sorted = sortByCompletionDateDesc([
      done("old", "2026-11-01T10:00:00Z"),
      done("missing"),
      done("new", "2026-11-20T18:00:00Z"),
      done("mid", "2026-11-10T12:00:00Z"),
    ]);
    expect(sorted.map((t) => t.task_id)).toEqual([
      "new",
      "mid",
      "old",
      "missing",
    ]);
  });
});

describe("tagOptions", () => {
  const all = [
    { tag_id: "tag1", title: "Family" },
    { tag_id: "tag2", title: "Work" },
  ];

  it("lists all tags when creating", () => {
    expect(tagOptions(all)).toEqual(all);
    expect(tagOptions(undefined)).toEqual([]);
  });

  it("adds the task's tags that 2Do's tag list leaves out, without duplicates", () => {
    const hidden = { tag_id: "tag3", title: "Marketing" };
    expect(tagOptions(all, { ...task, tags: [all[0], hidden] })).toEqual([
      ...all,
      hidden,
    ]);
  });

  it("offers the task's tags before the tag list has loaded", () => {
    expect(tagOptions(undefined, task)).toEqual(task.tags);
  });
});

describe("repeatRule", () => {
  const rule = (recurrence: Task["recurrence"]) =>
    repeatRule({ ...task, recurrence });
  it("describes 2Do's repeat shapes in words", () => {
    expect(rule(null)).toBeUndefined();
    expect(rule({ frequency: "none" })).toBeUndefined();
    expect(
      rule({
        frequency: "daily",
        based_on: "due_date",
        end_rule: { type: "never" },
      }),
    ).toBe("Daily");
    expect(rule({ frequency: "custom", interval: 3, unit: "day" })).toBe(
      "Every 3 days",
    );
    expect(rule({ frequency: "custom", interval: 1, unit: "week" })).toBe(
      "Every week",
    );
    expect(rule({ frequency: "weekly", weekdays: ["monday", "friday"] })).toBe(
      "Weekly on Mon, Fri",
    );
    expect(rule({ frequency: "monthly", weekday: "tuesday", ordinal: 2 })).toBe(
      "Monthly on the 2nd Tue",
    );
    expect(rule({ frequency: "monthly", weekday: "friday", ordinal: -1 })).toBe(
      "Monthly on the last Fri",
    );
    expect(rule({ frequency: "weekdays" })).toBe("On weekdays");
  });

  it("adds completion-based repeats and end rules", () => {
    expect(rule({ frequency: "weekly", based_on: "completion" })).toBe(
      "Weekly, after completion",
    );
    expect(
      rule({
        frequency: "daily",
        end_rule: { type: "after_count", occurrence_count: 5 },
      }),
    ).toBe("Daily, 5 times");
    expect(
      rule({
        frequency: "yearly",
        end_rule: { type: "on_date", date: "2027-01-01" },
      }),
    ).toBe("Yearly, until 2027-01-01");
  });

  it("reads 2Do's misnamed monthly weekday and end date keys", () => {
    const reported = {
      frequency: "monthly",
      ordinal: 2,
      wkdy: "tuesday",
      end_rule: { type: "on_date", "ldt ": "2027-06-30" },
    };
    expect(rule(reported as Task["recurrence"])).toBe(
      "Monthly on the 2nd Tue, until 2027-06-30",
    );
  });
});

describe("repeat fields", () => {
  const values = { ...taskToValues(task), notes: "", tag_ids: [] };
  const withRepeat = (recurrence: Task["recurrence"]) => ({
    ...task,
    recurrence,
  });

  it("turns form values into a recurrence, with weekdays in week order", () => {
    expect(recurrenceArgs({ is_repeating: true, repeat: "none" })).toEqual({
      frequency: "none",
    });
    expect(recurrenceArgs({ is_repeating: false, repeat: "daily" })).toEqual({
      frequency: "none",
    });
    expect(
      recurrenceArgs({
        ...repeatValues(),
        is_repeating: true,
        repeat: "daily",
      }),
    ).toEqual({
      frequency: "daily",
      based_on: "due_date",
      end_rule: { type: "never" },
    });
    expect(
      recurrenceArgs({
        ...repeatValues(),
        is_repeating: true,
        repeat: "weekly",
        repeat_days: ["friday", "monday"],
        repeat_from: "completion",
      }),
    ).toMatchObject({
      frequency: "weekly",
      weekdays: ["monday", "friday"],
      based_on: "completion",
    });
    expect(
      recurrenceArgs({
        ...repeatValues(),
        is_repeating: true,
        repeat: "weekly",
      }),
    ).not.toHaveProperty("weekdays");
    expect(
      recurrenceArgs({
        ...repeatValues(),
        is_repeating: true,
        repeat: "custom",
        repeat_interval: "3",
        repeat_unit: "week",
      }),
    ).toMatchObject({ interval: 3, unit: "week" });
    expect(
      recurrenceArgs({
        ...repeatValues(),
        is_repeating: true,
        repeat: "monthly",
        repeat_ordinal: "-1",
        repeat_weekday: "friday",
      }),
    ).toMatchObject({ weekday: "friday", ordinal: -1 });
    expect(
      recurrenceArgs({
        ...repeatValues(),
        is_repeating: true,
        repeat: "monthly",
      }),
    ).not.toHaveProperty("ordinal");
  });

  it("sends end rules", () => {
    const daily = { ...repeatValues(), is_repeating: true, repeat: "daily" };
    expect(
      recurrenceArgs({ ...daily, repeat_end: "after_count", repeat_count: "5" })
        .end_rule,
    ).toEqual({
      type: "after_count",
      occurrence_count: 5,
    });
    expect(
      recurrenceArgs({
        ...daily,
        repeat_end: "on_date",
        repeat_until: fullDay(2027, 0, 31),
      }).end_rule,
    ).toEqual({
      type: "on_date",
      date: "2027-01-31",
    });
  });

  it("reads a task's repeat back into the same recurrence", () => {
    const shapes: Task["recurrence"][] = [
      { frequency: "daily", based_on: "due_date", end_rule: { type: "never" } },
      {
        frequency: "custom",
        interval: 3,
        unit: "day",
        based_on: "due_date",
        end_rule: { type: "never" },
      },
      {
        frequency: "weekly",
        weekdays: ["monday", "thursday"],
        based_on: "completion",
        end_rule: { type: "never" },
      },
      {
        frequency: "monthly",
        weekday: "tuesday",
        ordinal: 2,
        based_on: "due_date",
        end_rule: { type: "after_count", occurrence_count: 4 },
      },
    ];
    for (const r of shapes)
      expect(recurrenceArgs(repeatValues(withRepeat(r)))).toEqual(r);
    const reported = {
      frequency: "yearly",
      based_on: "due_date",
      end_rule: { type: "on_date", "ldt ": "2027-06-30" },
    };
    expect(
      recurrenceArgs(repeatValues(withRepeat(reported as Task["recurrence"])))
        .end_rule,
    ).toEqual({
      type: "on_date",
      date: "2027-06-30",
    });
    expect(repeatValues(task)).toMatchObject({
      is_repeating: false,
      repeat: "daily",
    });
  });

  it("leaves a repeat the form can't show alone", () => {
    const odd = withRepeat({ frequency: "hourly", based_on: "due_date" });
    expect(repeatValues(odd).repeat).toBeUndefined();
  });

  it("validates a repeat's numbers to 2Do's limits", () => {
    expect(repeatValueError("interval", "999")).toBeUndefined();
    expect(repeatValueError("interval", "1000")).toBe(
      "Enter a whole number from 1 to 999",
    );
    expect(repeatValueError("count", "0")).toBe(
      "Enter a whole number from 1 to 99",
    );
    expect(repeatValueError("count", "2.5")).toBeDefined();
  });

  it("creates with a repeat, and sends a repeat on edit only when it changed", async () => {
    await saveTask({ ...values, is_repeating: true, repeat: "weekdays" });
    expect(sent()[0][1].recurrence).toEqual({
      frequency: "weekdays",
      based_on: "due_date",
      end_rule: { type: "never" },
    });
    await saveTask(values);
    expect(sent()[1][1]).not.toHaveProperty("recurrence");

    const daily = withRepeat({
      frequency: "daily",
      based_on: "due_date",
      end_rule: { type: "never" },
    });
    await saveTask(taskToValues(daily), daily);
    expect(sent()[2][1]).not.toHaveProperty("recurrence");
    await saveTask(
      { ...taskToValues(daily), repeat_from: "completion" },
      daily,
    );
    expect(sent()[3][1].recurrence).toMatchObject({
      frequency: "daily",
      based_on: "completion",
    });
    await saveTask({ ...taskToValues(daily), is_repeating: false }, daily);
    expect(sent()[4][1].recurrence).toEqual({ frequency: "none" });
    await saveTask({ ...taskToValues(daily), repeat: undefined }, daily);
    expect(sent()[5][1]).not.toHaveProperty("recurrence");
  });

  it("starts a repeating task with no dates today", async () => {
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    await saveTask({
      ...values,
      start: null,
      due: null,
      is_repeating: true,
      repeat: "daily",
    });
    expect(sent()[0][1]).toMatchObject({
      start_date: today,
      recurrence: { frequency: "daily" },
    });
    expect(sent()[0][1]).not.toHaveProperty("start_time");
    await saveTask({
      ...values,
      start: null,
      due: fullDay(2027, 0, 5),
      is_repeating: true,
      repeat: "daily",
    });
    expect(sent()[1][1]).not.toHaveProperty("start_date");
    await saveTask({ ...values, start: null, due: null });
    expect(sent()[2][1]).not.toHaveProperty("start_date");
  });
});
