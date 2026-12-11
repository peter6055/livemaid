import { expect, test, type APIRequestContext } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";

const mutationHeaders = () => ({
  Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
  ...standaloneOwnerHeader(),
});

async function createFolder(
  request: APIRequestContext,
  name: string,
  parentId?: string | null,
): Promise<Record<string, unknown> & { id: string }> {
  const res = await request.post("/api/folders", {
    headers: mutationHeaders(),
    data: { name, parentId },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()) as Record<string, unknown> & { id: string };
}

async function createDiagram(
  request: APIRequestContext,
  name: string,
  folderId: string | null = null,
): Promise<Record<string, unknown> & { id: string }> {
  const res = await request.post("/api/diagrams", {
    headers: mutationHeaders(),
    data: { name, type: "flowchart", code: "flowchart TD\n  A --> B", folderId },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()) as Record<string, unknown> & { id: string };
}

async function getJson<T>(request: APIRequestContext, url: string): Promise<T> {
  const res = await request.get(url);
  expect(res.status(), `GET ${url}`).toBe(200);
  return (await res.json()) as T;
}

test.describe("standalone resource-reference contract", () => {
  test("standalone references distinguish omission, root and invalid values", async ({
    request,
  }) => {
    const folderA = await createFolder(request, "contracts-a");
    const folderB = await createFolder(request, "contracts-b");
    const child = await createFolder(request, "contracts-child", folderA.id);
    const diagram = await createDiagram(request, "contracts-diagram", folderA.id);
    const createdDiagrams: string[] = [diagram.id];
    const createdFolders: string[] = [folderA.id, folderB.id, child.id];

    try {
      // Omission preserves an existing reference on PUT.
      const renamed = await request.put(`/api/diagrams/${diagram.id}`, {
        headers: mutationHeaders(),
        data: { name: "contracts-renamed" },
      });
      expect(renamed.status(), await renamed.text()).toBe(200);
      expect(
        (await getJson<{ folderId: string | null }>(request, `/api/diagrams/${diagram.id}`))
          .folderId,
      ).toBe(folderA.id);
      const renamedFolder = await request.put(`/api/folders/${child.id}`, {
        headers: mutationHeaders(),
        data: { name: "contracts-child-renamed" },
      });
      expect(renamedFolder.status(), await renamedFolder.text()).toBe(200);
      expect(
        (await getJson<{ parentId: string | null }>(request, `/api/folders/${child.id}`)).parentId,
      ).toBe(folderA.id);

      // Every malformed supplied value is a 400 and never detaches.
      for (const invalid of [123, true, false, 0, {}, [], "", " ", " padded", "a/b", "../x"]) {
        const diagramRes = await request.put(`/api/diagrams/${diagram.id}`, {
          headers: mutationHeaders(),
          data: { name: "contracts-invalid", folderId: invalid },
        });
        expect(diagramRes.status(), `PUT diagram folderId=${JSON.stringify(invalid)}`).toBe(400);
        const folderRes = await request.put(`/api/folders/${child.id}`, {
          headers: mutationHeaders(),
          data: { name: "contracts-invalid", parentId: invalid },
        });
        expect(folderRes.status(), `PUT folder parentId=${JSON.stringify(invalid)}`).toBe(400);
      }
      const afterInvalidDiagram = await getJson<{
        folderId: string | null;
        updatedAt: string;
      }>(request, `/api/diagrams/${diagram.id}`);
      expect(afterInvalidDiagram.folderId).toBe(folderA.id);
      expect(afterInvalidDiagram.updatedAt).toBe(
        (await getJson<{ updatedAt: string }>(request, `/api/diagrams/${diagram.id}`)).updatedAt,
      );
      expect(
        (await getJson<{ parentId: string | null }>(request, `/api/folders/${child.id}`)).parentId,
      ).toBe(folderA.id);

      // A well-formed but absent reference is the concealed 404 and changes nothing.
      const absent = "absent-contracts-reference";
      const diagramBefore = JSON.stringify(await getJson(request, `/api/diagrams/${diagram.id}`));
      const missingDiagram = await request.put(`/api/diagrams/${diagram.id}`, {
        headers: mutationHeaders(),
        data: { folderId: absent },
      });
      expect(missingDiagram.status()).toBe(404);
      expect(await missingDiagram.text()).toBe(JSON.stringify({ error: "Folder not found" }));
      expect(JSON.stringify(await getJson(request, `/api/diagrams/${diagram.id}`))).toBe(
        diagramBefore,
      );
      const missingFolder = await request.put(`/api/folders/${child.id}`, {
        headers: mutationHeaders(),
        data: { parentId: absent },
      });
      expect(missingFolder.status()).toBe(404);
      expect(await missingFolder.text()).toBe(JSON.stringify({ error: "Folder not found" }));

      // Explicit null selects root; a live reference moves again.
      const rootDiagram = await request.put(`/api/diagrams/${diagram.id}`, {
        headers: mutationHeaders(),
        data: { folderId: null },
      });
      expect(rootDiagram.status(), await rootDiagram.text()).toBe(200);
      expect(
        (await getJson<{ folderId: string | null }>(request, `/api/diagrams/${diagram.id}`))
          .folderId,
      ).toBeNull();
      const moveDiagram = await request.put(`/api/diagrams/${diagram.id}`, {
        headers: mutationHeaders(),
        data: { folderId: folderB.id },
      });
      expect(moveDiagram.status(), await moveDiagram.text()).toBe(200);
      expect(
        (await getJson<{ folderId: string | null }>(request, `/api/diagrams/${diagram.id}`))
          .folderId,
      ).toBe(folderB.id);

      const rootFolder = await request.put(`/api/folders/${child.id}`, {
        headers: mutationHeaders(),
        data: { parentId: null },
      });
      expect(rootFolder.status(), await rootFolder.text()).toBe(200);
      expect(
        (await getJson<{ parentId: string | null }>(request, `/api/folders/${child.id}`)).parentId,
      ).toBeNull();
      const moveFolder = await request.put(`/api/folders/${child.id}`, {
        headers: mutationHeaders(),
        data: { parentId: folderA.id },
      });
      expect(moveFolder.status(), await moveFolder.text()).toBe(200);
      expect(
        (await getJson<{ parentId: string | null }>(request, `/api/folders/${child.id}`)).parentId,
      ).toBe(folderA.id);

      // POST omission/null default to root; an own reference is accepted.
      for (const [label, folderId, expected] of [
        ["omitted", undefined, null],
        ["null", null, null],
        ["own", folderA.id, folderA.id],
      ] as const) {
        const res = await request.post("/api/diagrams", {
          headers: mutationHeaders(),
          data: { name: `contracts-post-${label}`, folderId },
        });
        const body = await res.text();
        expect(res.status(), `${label} diagram POST -> ${res.status()} ${body}`).toBe(201);
        const created = JSON.parse(body) as { id: string; folderId: string | null };
        createdDiagrams.push(created.id);
        expect(created.folderId, `${label} diagram folderId`).toBe(expected);
      }
      for (const [label, parentId, expected] of [
        ["omitted", undefined, null],
        ["null", null, null],
        ["own", folderA.id, folderA.id],
      ] as const) {
        const res = await request.post("/api/folders", {
          headers: mutationHeaders(),
          data: { name: `contracts-post-folder-${label}`, parentId },
        });
        const body = await res.text();
        expect(res.status(), `${label} folder POST -> ${res.status()} ${body}`).toBe(201);
        const created = JSON.parse(body) as { id: string; parentId: string | null };
        createdFolders.push(created.id);
        expect(created.parentId, `${label} folder parentId`).toBe(expected);
      }
    } finally {
      for (const id of createdDiagrams) {
        await request.delete(`/api/diagrams/${id}`, { headers: mutationHeaders() }).catch(() => {});
      }
      for (const id of createdFolders) {
        await request.delete(`/api/folders/${id}`, { headers: mutationHeaders() }).catch(() => {});
      }
    }
  });
});
