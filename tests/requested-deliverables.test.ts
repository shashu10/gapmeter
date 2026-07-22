import { describe, expect, test } from "bun:test";

import { extractRequestedDeliverables } from "../src/kernel/requested-deliverables.ts";

describe("requested deliverable extraction", () => {
  test("v16 recognizes direct concrete output paths without treating mentioned inputs as outputs", () => {
    const instruction = [
      "Create a file /app/service.proto containing the protocol.",
      "The existing /app/fixture.json and /app/reference.py are inputs.",
      "Create /app/server.py, in which you implement the service.",
      "Write me smoke-result.txt with the final status.",
      "Do not create debug.log.",
      "Do not write /tmp/debug.txt.",
    ].join("\n");

    expect(extractRequestedDeliverables(instruction, "/app").map((item) => item.displayPath)).toEqual([
      "service.proto",
    ]);
    expect(extractRequestedDeliverables(instruction, "/app", {
      includeDirectPathDirectives: true,
    }).map((item) => item.displayPath)).toEqual([
      "service.proto",
      "server.py",
      "smoke-result.txt",
    ]);
  });

  test("keeps direct relative paths inside the selected workspace", () => {
    const deliverables = extractRequestedDeliverables(
      "Implement ./src/worker.ts and update nested/config.yaml.",
      "/workspace/project",
      { includeDirectPathDirectives: true },
    );

    expect(deliverables).toEqual([
      {
        displayPath: "src/worker.ts",
        absolutePath: "/workspace/project/src/worker.ts",
      },
      {
        displayPath: "nested/config.yaml",
        absolutePath: "/workspace/project/nested/config.yaml",
      },
    ]);
  });
});
