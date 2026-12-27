import { describe, expect, test } from "bun:test";
import { type ProjectStatus, unsettled } from "../src/code/project-status.ts";
import { folderUploads, uploadBatches } from "../src/code/projects.tsx";

/**
 * ADR-0115: a missed `project.updated` used to leave "Setting up" on a project that was ready. The
 * poller is the fallback, and what it asks is this.
 */

const rows = (...statuses: ProjectStatus[]) => statuses.map((status) => ({ status }));

describe("a project list that is still moving", () => {
  test("is one with a project being set up", () => {
    expect(unsettled(rows("setting_up"))).toBe(true);
    expect(unsettled(rows("pending"))).toBe(true);
    expect(unsettled(rows("ready", "setting_up"))).toBe(true);
  });

  test("is not one where everything has settled, one way or the other", () => {
    expect(unsettled(rows("ready"))).toBe(false);
    expect(unsettled(rows("error"))).toBe(false);
    expect(unsettled(rows("ready", "error"))).toBe(false);
    expect(unsettled([])).toBe(false);
    expect(unsettled(undefined)).toBe(false);
  });
});

test("a chosen folder is the project: its files where they are in it, without its name or its .git", () => {
  const chosen = (path: string) => {
    const file = new File(["x"], path.slice(path.lastIndexOf("/") + 1));
    Object.defineProperty(file, "webkitRelativePath", { value: path });
    return file;
  };
  const paths = (files: File[]) => folderUploads(files).map((one) => one.path);
  expect(
    paths([
      chosen("site/README.md"),
      chosen("site/src/app.ts"),
      chosen("site/.git/config"),
      chosen("site/.gitignore"),
      chosen("site/.perch/project.json"),
    ]),
  ).toEqual(["README.md", "src/app.ts", ".gitignore", ".perch/project.json"]);
  // Where a browser hands over loose files instead, they are still files.
  const loose = new File(["x"], "notes.txt");
  Object.defineProperty(loose, "webkitRelativePath", { value: "" });
  expect(paths([loose])).toEqual(["notes.txt"]);
});

test("a large folder goes up in more than one request, each file once and in its order", () => {
  const MB = 1024 * 1024;
  const one = (path: string, size: number) => {
    const file = new File([], path);
    Object.defineProperty(file, "size", { value: size });
    return { path, file };
  };
  const sizes = (uploads: ReturnType<typeof one>[]) =>
    uploadBatches(uploads).map((batch) => batch.map((upload) => upload.path));
  expect(sizes([one("a", 20 * MB), one("b", 20 * MB), one("c", MB), one("d", 90 * MB)])).toEqual([
    ["a"],
    ["b", "c"],
    ["d"],
  ]);
  expect(sizes([one("a", 1), one("b", 0)])).toEqual([["a", "b"]]);
  // But the devcontainer after all of them: its command runs when it arrives.
  expect(
    sizes([one(".devcontainer/devcontainer.json", 1), one("a", 32 * MB), one("b", 1)]),
  ).toEqual([["a"], ["b", ".devcontainer/devcontainer.json"]]);
  expect(sizes([])).toEqual([]);
});
