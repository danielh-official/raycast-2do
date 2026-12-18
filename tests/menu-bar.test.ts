import { beforeEach, describe, expect, it, vi } from "vitest";
import { is2DoRunning, loadMenuBar, menuBarTitle, menuGroups, showIn2Do } from "../extension/src/menu-bar";
import type { Task } from "../extension/src/2do";

const { runAppleScript } = vi.hoisted(() => ({ runAppleScript: vi.fn() }));
vi.mock("@raycast/utils", () => ({ runAppleScript }));
vi.mock("@raycast/api", () => ({
  Form: { DatePicker: { isFullDay: (d?: Date | null) => !!d && d.getMilliseconds() === 1 } },
}));

const task = (over: Partial<Task> & Pick<Task, "task_id">): Task => ({
  title: over.task_id,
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

const sent = () =>
  runAppleScript.mock.calls
    .filter(([, args]) => Array.isArray(args))
    .map(([, [command, args]]) => [command, JSON.parse(args)]);

beforeEach(() => runAppleScript.mockReset());

describe("is2DoRunning", () => {
  it("asks without launching 2Do", async () => {
    runAppleScript.mockResolvedValue("true");
    expect(await is2DoRunning()).toBe(true);
    expect(runAppleScript).toHaveBeenCalledWith('application "2Do" is running');
  });

  it("is false when 2Do is closed or the check fails", async () => {
    runAppleScript.mockResolvedValueOnce("false").mockRejectedValueOnce(new Error("boom"));
    expect(await is2DoRunning()).toBe(false);
    expect(await is2DoRunning()).toBe(false);
  });
});

describe("loadMenuBar", () => {
  it("never queries 2Do while it is closed", async () => {
    runAppleScript.mockResolvedValue("false");
    expect(await loadMenuBar()).toBeNull();
    expect(sent()).toEqual([]);
  });

  it("returns Today (Now) tasks in order, the Inbox, and the other lists by group", async () => {
    const now = new Date(2026, 11, 18, 12);
    const replies: Record<string, object> = {
      query_tasks: {
        item_count: 3,
        total_count: 3,
        tasks: [
          task({ task_id: "late", start_date: "2026-12-18", start_time: "10:00" }),
          task({ task_id: "early", start_date: "2026-12-18", start_time: "08:00" }),
          task({ task_id: "future", start_date: "2026-12-18", start_time: "18:00" }),
        ],
      },
      list_lists: {
        list: [
          { list_id: "in", collection_id: "list:in", title: "Inbox", list_group_id: "collect" },
          { list_id: "w", collection_id: "list:w", title: "Work", list_group_id: "lists" },
          { list_id: "old", collection_id: "list:old", title: "Old", list_group_id: "lists", archived: true },
        ],
      },
      list_smart_lists: { smart_lists: [] },
      list_list_groups: {
        list_groups: [
          { list_group_id: "collect", title: "COLLECT", type: "collect" },
          { list_group_id: "lists", title: "LISTS", type: "all_lists" },
        ],
      },
    };
    runAppleScript.mockImplementation(async (_script, args) => (args ? JSON.stringify(replies[args[0]]) : "true"));
    const data = await loadMenuBar(now);
    expect(data?.tasks.map((t) => t.task_id)).toEqual(["early", "late"]);
    expect(data?.inbox?.list_id).toBe("in");
    expect(data?.groups).toEqual([
      { title: "LISTS", entries: [expect.objectContaining({ title: "Work", args: { list_id: "w" } })] },
    ]);
    expect(sent().find(([c]) => c === "query_tasks")).toEqual([
      "query_tasks",
      expect.objectContaining({ focus: "today", paused_filter: "hide" }),
    ]);
  });
});

describe("menuGroups", () => {
  const groups = [
    { list_group_id: "focus", title: "FOCUS", type: "focus" },
    { list_group_id: "pinned", title: "PINNED", type: "any" },
    { list_group_id: "lists", title: "LISTS", type: "all_lists" },
    { list_group_id: "smart", title: "SMART LISTS", type: "smart_lists" },
  ];
  const list = (id: string, group?: string) => ({
    list_id: id,
    collection_id: `list:${id}`,
    title: id,
    list_group_id: group,
  });

  it("follows 2Do's group order, puts smart lists in their group, and drops empty groups", () => {
    const result = menuGroups(
      groups,
      [list("a", "lists"), list("p", "pinned")],
      [{ smart_list_id: "s", collection_id: "smart-list:s", title: "S" }],
    );
    expect(result.map((g) => [g.title, g.entries.map((e) => [e.command, e.args])])).toEqual([
      ["PINNED", [["select_list", { list_id: "p" }]]],
      ["LISTS", [["select_list", { list_id: "a" }]]],
      ["SMART LISTS", [["select_smart_list", { smart_list_id: "s" }]]],
    ]);
  });

  it("puts lists from unknown groups under Lists", () => {
    const result = menuGroups(groups, [list("x", "gone"), list("y")], []);
    expect(result).toEqual([
      { title: "LISTS", entries: [expect.objectContaining({ title: "x" }), expect.objectContaining({ title: "y" })] },
    ]);
  });
});

describe("showIn2Do", () => {
  it("selects in 2Do, then brings it to the front", async () => {
    runAppleScript.mockResolvedValue("{}");
    await showIn2Do("select_focus", { focus: "today" });
    expect(sent()).toEqual([["select_focus", { focus: "today" }]]);
    expect(runAppleScript).toHaveBeenLastCalledWith('tell application "2Do" to activate');
  });
});

describe("menuBarTitle", () => {
  it("keeps short titles and truncates long ones", () => {
    expect(menuBarTitle("Buy milk")).toBe("Buy milk");
    const long = "x".repeat(80);
    expect(menuBarTitle(long)).toHaveLength(50);
    expect(menuBarTitle(long).endsWith("…")).toBe(true);
  });
});
