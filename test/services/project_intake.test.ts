import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectIntakeItem, resetProjectIntakeStatus, SYNC_ACTOR, wasPlacedBySync } from "../../src/services/project_intake";
import { createMockToolkit } from "../helpers";

function item(id: string, addedAt: Date, status: string | null, statusUpdatedAt: Date = new Date(addedAt.getTime() + 2000), lastActor: string = SYNC_ACTOR): ProjectIntakeItem {
    return {
        id,
        createdAt: addedAt.toISOString(),
        content: {
            number: 1,
            url: `https://github.com/shopware/shopware/issues/${id}`,
            timelineItems: { nodes: [{ actor: { login: lastActor }, project: { number: 27 } }] },
        },
        fieldValueByName: status === null ? null : { name: status, updatedAt: statusUpdatedAt.toISOString() },
    };
}

const projectInfoResponse = {
    organization: {
        projectV2: {
            id: "PROJECT",
            title: "Framework Group",
            fields: {
                nodes: [
                    {},
                    {
                        id: "STATUS",
                        name: "Status",
                        options: [
                            { id: "OPT_TRIAGE", name: "To Triage" },
                            { id: "OPT_BACKLOG", name: "Backlog" },
                            { id: "OPT_TODO", name: "ToDo" },
                        ],
                    },
                ],
            },
        },
    },
};

function itemsResponse(nodes: ProjectIntakeItem[], hasPreviousPage = false) {
    return {
        organization: {
            projectV2: {
                items: {
                    pageInfo: { startCursor: "cursor", hasPreviousPage },
                    nodes,
                },
            },
        },
    };
}

describe("wasPlacedBySync", () => {
    const added = new Date("2026-11-26T10:00:00Z");

    it("matches Backlog/Todo set right after the add, ignoring case", () => {
        expect(wasPlacedBySync(item("1", added, "Backlog"), "To Triage", 27)).toBe(true);
        expect(wasPlacedBySync(item("2", added, "ToDo"), "To Triage", 27)).toBe(true);
    });

    it("ignores items moved later", () => {
        const later = new Date(added.getTime() + 5 * 60 * 1000);
        expect(wasPlacedBySync(item("1", added, "Backlog", later), "To Triage", 27)).toBe(false);
    });

    it("ignores items already in the intake column, without status or in other columns", () => {
        expect(wasPlacedBySync(item("1", added, "To Triage"), "To Triage", 27)).toBe(false);
        expect(wasPlacedBySync(item("2", added, null), "To Triage", 27)).toBe(false);
        expect(wasPlacedBySync(item("3", added, "In Progress"), "To Triage", 27)).toBe(false);
        expect(wasPlacedBySync(item("4", added, "Done"), "To Triage", 27)).toBe(false);
    });

    it("ignores items a person moved right after the add", () => {
        const soon = new Date(added.getTime() + 9000);
        expect(wasPlacedBySync(item("1", added, "Backlog", soon, "some-user"), "To Triage", 27)).toBe(false);
    });

    it("only looks at status changes on the given board", () => {
        const synced = item("1", added, "Backlog");
        synced.content!.timelineItems!.nodes.push({ actor: { login: "some-user" }, project: { number: 21 } });
        expect(wasPlacedBySync(synced, "To Triage", 27)).toBe(true);
        expect(wasPlacedBySync(synced, "To Triage", 21)).toBe(false);
    });

    it("ignores items without a readable status change", () => {
        expect(wasPlacedBySync({ ...item("1", added, "Backlog"), content: null }, "To Triage", 27)).toBe(false);
    });

    it("does not reset Todo when Todo is the intake status", () => {
        expect(wasPlacedBySync(item("1", added, "Todo"), "Todo", 27)).toBe(false);
    });
});

describe("resetProjectIntakeStatus", () => {
    const originalDryRun = process.env.DRY_RUN;

    beforeEach(() => {
        delete process.env.DRY_RUN;
    });

    afterEach(() => {
        process.env.DRY_RUN = originalDryRun;
        if (originalDryRun === undefined) {
            delete process.env.DRY_RUN;
        }
    });

    it("moves only sync-placed items that were added within the lookback window", async () => {
        const now = Date.now();
        const toolkit = createMockToolkit();
        toolkit.github.graphql
            .mockResolvedValueOnce(projectInfoResponse)
            .mockResolvedValueOnce(itemsResponse([
                item("synced", new Date(now - 10 * 60 * 1000), "Backlog"),
                item("triaged", new Date(now - 10 * 60 * 1000), "Backlog", new Date(now - 60 * 1000)),
                item("old", new Date(now - 5 * 60 * 60 * 1000), "Backlog"),
            ]))
            .mockResolvedValue({});

        await resetProjectIntakeStatus(toolkit, { 27: "To Triage" }, 120);

        expect(toolkit.github.graphql).toHaveBeenCalledTimes(3);
        expect(toolkit.github.graphql.mock.calls[2][1]).toEqual({
            projectId: "PROJECT",
            itemId: "synced",
            fieldId: "STATUS",
            valueId: "OPT_TRIAGE",
        });
    });

    it("pages backwards until it reaches items older than the lookback window", async () => {
        const now = Date.now();
        const toolkit = createMockToolkit();
        toolkit.github.graphql
            .mockResolvedValueOnce(projectInfoResponse)
            .mockResolvedValueOnce(itemsResponse([item("b", new Date(now - 60 * 1000), "ToDo")], true))
            .mockResolvedValueOnce(itemsResponse([
                item("old", new Date(now - 5 * 60 * 60 * 1000), "Backlog"),
                item("a", new Date(now - 2 * 60 * 1000), "Backlog"),
            ], true))
            .mockResolvedValue({});

        await resetProjectIntakeStatus(toolkit, { 27: "To Triage" }, 120);

        expect(toolkit.github.graphql.mock.calls[1][1]).toMatchObject({ cursor: null });
        expect(toolkit.github.graphql.mock.calls[2][1]).toMatchObject({ cursor: "cursor" });
        expect(toolkit.github.graphql.mock.calls.slice(3).map(call => call[1].itemId)).toEqual(["a", "b"]);
    });

    it("does not write in dry run mode", async () => {
        process.env.DRY_RUN = "true";
        const toolkit = createMockToolkit();
        toolkit.github.graphql
            .mockResolvedValueOnce(projectInfoResponse)
            .mockResolvedValueOnce(itemsResponse([item("synced", new Date(Date.now() - 60 * 1000), "Backlog")]));

        await resetProjectIntakeStatus(toolkit, { 27: "To Triage" }, 120);

        expect(toolkit.github.graphql).toHaveBeenCalledTimes(2);
    });

    it("skips boards without the intake option", async () => {
        const toolkit = createMockToolkit();
        toolkit.github.graphql.mockResolvedValueOnce(projectInfoResponse);

        await resetProjectIntakeStatus(toolkit, { 27: "Needs Triage" }, 120);

        expect(toolkit.github.graphql).toHaveBeenCalledTimes(1);
        expect(toolkit.core.warning).toHaveBeenCalled();
    });
});
