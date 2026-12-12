import { expect, mock, spyOn, test } from "bun:test";
import { ReactFlowProvider, useStoreApi, type NodeChange, type NodeProps } from "@xyflow/react";
import { memo, Profiler, useLayoutEffect, useState, type ReactNode } from "react";
import { MemoryRouter } from "react-router";

import type { DramaWorkspace } from "@/pages/drama/workspace/use-workspace";
import type { CanvasDetailDto } from "@/api/canvas/type";
import type { CanvasEditorApi } from "@/components/canvas-editor/editor-api";
import type { CanvasGraphAdapterIO } from "@/components/canvas-editor/graph-adapter";
import {
  collaborationCapabilities,
  type CanvasSession,
} from "@/components/canvas-workbench/canvas-session";
import type { CollaborationWorkbenchConnection } from "@/hooks/use-canvas-collaboration";
import { installStaticMotionDom } from "@/tests/helpers/dom";
import type { CanvasEdge, CanvasNode, FlowNode } from "@/types";
import service from "@/utils/requests/service";
import { CanvasRoomPresence } from "@/utils/ws/canvas-presence";

const canvas: CanvasDetailDto = {
  id: "drag-context",
  title: "拖动画布",
  description: null,
  version: 1,
  createdAt: "",
  updatedAt: "",
  graph: {
    nodes: [
      {
        id: "dragged",
        type: "canvas",
        position: { x: 0, y: 0 },
        data: { kind: "script", label: "剧本" },
      },
      {
        id: "media",
        type: "canvas",
        position: { x: 400, y: 0 },
        data: { kind: "video", label: "视频" },
      },
    ],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  },
};

async function mountEditor(mode: "personal" | "collaboration", withAssetList = false) {
  const dom = await installStaticMotionDom();
  const { useDirectorStore } = await import("@/store/director");
  // DirectorStore 是模块级单例；清掉其他测试留下的导演台会话，避免挂载时误启动 WebGL 预览。
  useDirectorStore.getState().reset();
  const get = spyOn(service, "get").mockImplementation(async (url) => {
    if (url.includes("/mentions") || url === "/virtual-humans") return { items: [] };
    if (url.endsWith("/comments")) return { comments: [], usernames: {} };
    if (url === "/agent/models")
      return [{ key: "agent", name: "测试模型", vision: false, context_window: 64000 }];
    return [];
  });
  const { canvasNodeTypes } = await import("@/components/canvas-editor/renderers");
  const NodeView = canvasNodeTypes.canvas;
  let mediaCommits = 0;
  canvasNodeTypes.canvas = memo(function ProfiledNode(props: NodeProps<CanvasNode>) {
    return props.id === "media" ? (
      <Profiler id="media" onRender={() => mediaCommits++}>
        <NodeView {...props} />
      </Profiler>
    ) : (
      <NodeView {...props} />
    );
  });
  const { CanvasEditor } = await import("@/components/canvas-editor/canvas-editor");
  const { useCanvasEditor, useCanvasEditorNodes } =
    await import("@/components/canvas-editor/editor-api");
  const { createReadOnlyGraphAdapter } = await import("@/components/canvas-editor/graph-adapter");
  const { useOptionalCanvasSession } = await import("@/components/canvas-workbench/canvas-session");
  const { useCanvasGeneration } = await import("@/hooks/canvas-generation-adapter");
  const { PersonalWorkbench } = await import("@/pages/canvas/personal-workbench");
  const { CollaborationWorkbench } = await import("@/pages/canvas/collaboration-workbench");
  let graphIO: CanvasGraphAdapterIO | undefined;
  const changed = mock(() => {});
  const graphAdapter = {
    ...createReadOnlyGraphAdapter(canvas.graph, canvas.version),
    policy: "editable" as const,
    supportsLocalHistory: mode === "personal",
    changed,
    connect: (io: CanvasGraphAdapterIO) => {
      graphIO = io;
    },
    gestureVersion: mode === "collaboration" ? () => canvas.version : undefined,
    historyCommands:
      mode === "collaboration"
        ? { undo: () => false, redo: () => false, historyAvailable: true }
        : undefined,
  };
  const connection: CollaborationWorkbenchConnection = {
    state: {
      role: "owner",
      epoch: 2,
      pendingCount: 0,
      conflictCount: 0,
      ended: false,
      capabilities: collaborationCapabilities("owner", true, true),
    },
    generation: { epoch: 2, prepare: async () => ({}) },
    conflicts: { drafts: [], resolve: () => {}, undoResult: null, dismissUndo: () => {} },
    retrySync: async () => true,
    discardAccess: () => {},
    dispose: () => {},
  };
  let api: CanvasEditorApi | undefined;
  let session: CanvasSession | null = null;
  let nodes: FlowNode[] = [];
  let generation: ReturnType<typeof useCanvasGeneration> | undefined;
  let generationRenders = 0;
  let hostRenders = 0;
  let updateConnection: (next: CollaborationWorkbenchConnection) => void;
  let store: ReturnType<typeof useStoreApi<FlowNode, CanvasEdge>>;
  const SessionProbe = memo(function SessionProbe() {
    const value = useOptionalCanvasSession();
    useLayoutEffect(() => {
      session = value;
    }, [value]);
    return null;
  });
  /** 模拟独立 memo 节点订阅媒体生成能力，统计 Context 触发的渲染。 */
  const GenerationProbe = memo(function GenerationProbe() {
    const value = useCanvasGeneration();
    useLayoutEffect(() => {
      generation = value;
      generationRenders++;
    });
    return null;
  });
  function NodeProbe() {
    const value = useCanvasEditorNodes();
    useLayoutEffect(() => {
      nodes = value;
    }, [value]);
    return null;
  }
  const ApiProbe = memo(function ApiProbe() {
    const value = useCanvasEditor();
    const flowStore = useStoreApi<FlowNode, CanvasEdge>();
    useLayoutEffect(() => {
      api = value;
      store = flowStore;
    }, [flowStore, value]);
    return null;
  });
  let assetList;
  if (withAssetList) {
    const { AssetsOverlay } = await import("@/pages/drama/workspace/assets-overlay");
    const { AssetsUiContext } = await import("@/pages/drama/workspace/assets-ui");
    const { DramaWorkspaceContext } = await import("@/pages/drama/workspace/context");
    const workspace: DramaWorkspace = {
      drama: { id: "drama", imageModels: {} } as DramaWorkspace["drama"],
      jobs: [],
      save: "saved",
      refresh: async () => {},
      patch: async () => 1,
      applyEpisode: () => {},
      reportSave: () => {},
    };
    assetList = (
      <DramaWorkspaceContext.Provider value={workspace}>
        <AssetsUiContext.Provider
          value={{
            view: "list",
            setView: () => {},
            filter: { kind: "all" },
            type: "video",
            setType: () => {},
            multi: false,
            setMulti: () => {},
            selected: new Set(),
            setSelected: () => {},
            commands: { current: null },
            setNewDrama: () => {},
            generateAllTarget: null,
          }}
        >
          <AssetsOverlay />
        </AssetsUiContext.Provider>
      </DramaWorkspaceContext.Provider>
    );
  }
  const overlay = (
    <>
      <ApiProbe />
      <NodeProbe />
      <SessionProbe />
      <GenerationProbe />
      {assetList}
    </>
  );
  const shortcuts = { open: false, onOpenChange: () => {}, openShortcuts: () => {} };
  function SessionHost({ children }: { children?: ReactNode }) {
    hostRenders++;
    const [currentConnection, setConnection] = useState(connection);
    useLayoutEffect(() => {
      updateConnection = setConnection;
    }, []);
    const [presence] = useState(() => new CanvasRoomPresence(canvas.id, 2));
    return mode === "personal" ? (
      <PersonalWorkbench shortcuts={shortcuts}>{children}</PersonalWorkbench>
    ) : (
      <CollaborationWorkbench
        shortcuts={shortcuts}
        connection={currentConnection}
        presence={presence}
      >
        {children}
      </CollaborationWorkbench>
    );
  }
  const change = (changes: NodeChange<FlowNode>[]) =>
    dom.act(async () => {
      store.getState().onNodesChange?.(changes);
    });
  const view = await dom.mount(
    <MemoryRouter>
      <ReactFlowProvider>
        <CanvasEditor
          canvas={canvas}
          graphAdapter={graphAdapter}
          recovery={null}
          onConflict={() => {}}
          menuItems={() => []}
          overlay={overlay}
          sessionHost={<SessionHost />}
        />
      </ReactFlowProvider>
    </MemoryRouter>,
  );
  return {
    view,
    dom,
    get,
    changed,
    getGraphIO: () => graphIO!,
    getFlow: () => store.getState(),
    zoom: (value: number) => dom.act(async () => store.setState({ transform: [0, 0, value] })),
    snapshot: () => ({
      api,
      session,
      nodes,
      generation,
      generationRenders,
      mediaCommits,
      hostRenders,
    }),
    changeCollaboration: (state: Partial<CollaborationWorkbenchConnection["state"]>) =>
      dom.act(async () =>
        updateConnection({ ...connection, state: { ...connection.state, ...state } }),
      ),
    change,
    drag: () =>
      change([{ id: "dragged", type: "position", position: { x: 64, y: 0 }, dragging: true }]),
    dispose: async () => {
      await view.unmount();
      useDirectorStore.getState().reset();
      await dom.flush();
      canvasNodeTypes.canvas = NodeView;
      get.mockRestore();
      dom.restore();
    },
  };
}

for (const mode of ["personal", "collaboration"] as const) {
  const name = mode === "personal" ? "个人画布" : "协作画布";
  test(`${name}拖动时只更新视图，松手后提交节点位置`, async () => {
    const editor = await mountEditor(mode);
    try {
      const before = editor.snapshot();
      await editor.drag();
      const after = editor.snapshot();
      expect(editor.getFlow().nodeLookup.get("dragged")?.position.x).toBe(64);
      expect(after.nodes).toBe(before.nodes);
      expect(after.api).toBe(before.api);
      await editor.change([{ id: "dragged", type: "position", dragging: false }]);
      expect(editor.snapshot().nodes.find((node) => node.id === "dragged")?.position.x).toBe(64);
      expect(editor.getFlow().nodeLookup.get("dragged")?.dragging).toBe(false);
    } finally {
      await editor.dispose();
    }
  });

  test(`${name}拖动时会话和生成能力引用稳定，旁边的生成订阅者不重渲染`, async () => {
    const editor = await mountEditor(mode);
    try {
      const before = editor.snapshot();
      expect(before.session).toBeTruthy();
      expect(before.generation?.canGenerate).toBe(true);
      expect(before.mediaCommits).toBeGreaterThan(0);
      await editor.drag();
      const after = editor.snapshot();
      expect(after.generation).toBe(before.generation);
      expect(after.generationRenders).toBe(before.generationRenders);
      expect(after.session).toBe(before.session);
      expect(after.mediaCommits).toBe(before.mediaCommits);
      expect(after.hostRenders).toBe(before.hostRenders);
      expect(after.api?.session).toBe(after.session);
    } finally {
      await editor.dispose();
    }
  });
}

test("个人画布多选拖动只在松手时保存一次，撤销同时还原两项位置", async () => {
  const editor = await mountEditor("personal");
  try {
    const io = editor.getGraphIO();
    const deadline = performance.now() + 1000;
    while (!io.read() && performance.now() < deadline) await editor.dom.flush(10);
    expect(io.read()).not.toBeNull();
    editor.changed.mockClear();
    await editor.change([
      { id: "dragged", type: "position", position: { x: 64, y: 0 }, dragging: true },
      { id: "media", type: "position", position: { x: 464, y: 0 }, dragging: true },
    ]);
    expect(io.read()?.nodes.map((node) => node.position.x)).toEqual([0, 400]);
    expect(editor.changed).toHaveBeenCalledTimes(0);
    await editor.change([
      { id: "dragged", type: "position", position: { x: 50, y: 0 }, dragging: false },
      { id: "media", type: "position", position: { x: 450, y: 0 }, dragging: false },
    ]);
    expect(editor.changed).toHaveBeenCalledTimes(1);
    expect(io.read()?.nodes.map((node) => node.position.x)).toEqual([50, 450]);
    await editor.dom.act(async () => expect(editor.snapshot().api?.history.undo()).toBe(true));
    expect(io.read()?.nodes.map((node) => node.position.x)).toEqual([0, 400]);
    expect(editor.snapshot().api?.history.canUndo).toBe(false);
  } finally {
    await editor.dispose();
  }
});

test("协作图谱更新保留拖动位置和远端内容，松手仍使用手势开始时的版本", async () => {
  const editor = await mountEditor("collaboration");
  try {
    await editor.drag();
    const io = editor.getGraphIO();
    const remote = io.read() ?? canvas.graph;
    await editor.dom.act(async () => {
      io.render({
        ...remote,
        nodes: remote.nodes.map((node) =>
          node.id === "dragged"
            ? { ...node, position: { x: 24, y: 0 }, data: { ...node.data, label: "远端更新" } }
            : node,
        ),
      });
    });
    expect(editor.getFlow().nodeLookup.get("dragged")).toMatchObject({
      position: { x: 64, y: 0 },
      data: { label: "远端更新" },
    });
    expect(editor.snapshot().nodes.find((node) => node.id === "dragged")?.position.x).toBe(24);
    expect(io.takeFinishedGestures?.().size).toBe(0);
    await editor.change([{ id: "dragged", type: "position", dragging: false }]);
    expect(editor.snapshot().nodes.find((node) => node.id === "dragged")?.position.x).toBe(64);
    expect(io.takeFinishedGestures?.().get("dragged")).toEqual({
      active: false,
      position: { x: 0, y: 0 },
      revision: canvas.version,
    });
  } finally {
    await editor.dispose();
  }
});

test("同批选中与更换节点内容时，画布仍能独立保存已落定的坐标", async () => {
  const editor = await mountEditor("personal");
  try {
    await editor.change([
      { id: "dragged", type: "select", selected: true },
      { id: "dragged", type: "position", position: { x: 64, y: 0 }, dragging: true },
    ]);
    const liveNode = editor.getFlow().nodes.find(({ id }) => id === "dragged")!;
    expect(liveNode).toMatchObject({ position: { x: 64, y: 0 }, selected: true });
    await editor.change([
      {
        id: liveNode.id,
        type: "replace",
        item: { ...liveNode, data: { ...liveNode.data, label: "内容更新" } },
      },
    ]);
    expect(editor.snapshot().nodes.find(({ id }) => id === "dragged")).toMatchObject({
      position: { x: 0, y: 0 },
      data: { label: "内容更新" },
    });
    expect(editor.getFlow().nodes.find(({ id }) => id === "dragged")).toMatchObject({
      position: { x: 64, y: 0 },
      data: { label: "内容更新" },
    });
    await editor.change([{ id: "dragged", type: "position", dragging: false }]);
    expect(editor.snapshot().nodes.find(({ id }) => id === "dragged")?.position.x).toBe(64);
  } finally {
    await editor.dispose();
  }
});

test("拖入组时用松手坐标归组，撤销一步同时还原归组和位置", async () => {
  const editor = await mountEditor("personal");
  try {
    await editor.change([
      {
        type: "add",
        item: {
          id: "group",
          type: "group",
          position: { x: 800, y: 0 },
          width: 500,
          height: 550,
          data: { label: "一组" },
        },
        index: 0,
      },
    ]);
    await editor.change([
      { id: "dragged", type: "position", position: { x: 400, y: 20 }, dragging: true },
    ]);
    editor.changed.mockClear();
    await editor.dom.act(async () => {
      const flow = editor.getFlow();
      const dragged = flow.nodes.find(({ id }) => id === "dragged")!;
      flow.onNodesChange?.([
        { id: dragged.id, type: "position", position: { x: 820, y: 20 }, dragging: false },
      ]);
      flow.onNodeDragStop?.(new MouseEvent("mouseup"), dragged, [dragged]);
    });
    expect(editor.snapshot().nodes.find(({ id }) => id === "dragged")).toMatchObject({
      parentId: "group",
      position: { x: 20, y: 20 },
    });
    expect(editor.changed).toHaveBeenCalledTimes(1);
    await editor.dom.act(async () => expect(editor.snapshot().api?.history.undo()).toBe(true));
    const restored = editor.snapshot().nodes.find(({ id }) => id === "dragged");
    expect(restored?.position).toEqual({ x: 0, y: 0 });
    expect(restored?.parentId).toBeUndefined();
  } finally {
    await editor.dispose();
  }
});

test("缩放按钮显示实时百分比，数值使用普通文本", async () => {
  const editor = await mountEditor("personal");
  try {
    await editor.zoom(0.724);
    const trigger = editor.view.container.querySelector('[aria-label="缩放"]');
    expect(trigger?.textContent).toBe("72%");
    expect(trigger?.querySelector("number-flow-react")).toBeNull();
    expect(trigger?.querySelector("span.tabular-nums")?.textContent).toBe("72%");
  } finally {
    await editor.dispose();
  }
});

test("协作状态变化只在生成能力变化时通知生成订阅者", async () => {
  const editor = await mountEditor("collaboration");
  try {
    const before = editor.snapshot();
    await editor.changeCollaboration({ pendingCount: 1 });
    const pending = editor.snapshot();
    expect(pending.session?.state.pendingCount).toBe(1);
    expect(pending.generationRenders).toBe(before.generationRenders);
    await editor.changeCollaboration({
      role: "editor",
      capabilities: collaborationCapabilities("editor", false, false),
    });
    const denied = editor.snapshot();
    expect(denied.generation?.canGenerate).toBe(false);
    expect(denied.generation?.epoch).toBe(2);
    expect(await denied.generation?.prepare("media", "model", {})).toBeNull();
    await editor.changeCollaboration({ ended: false });
    expect(editor.snapshot().generation?.canGenerate).toBe(true);
  } finally {
    await editor.dispose();
  }
});

test("移除最后一个节点后显示空画布提示，添加节点后收起", async () => {
  const editor = await mountEditor("personal");
  try {
    const emptyState = () => editor.view.container.querySelector('[aria-label="从一个节点开始"]');
    expect(emptyState()).toBeNull();
    const { nodes } = editor.snapshot();
    await editor.change(nodes.map(({ id }) => ({ id, type: "remove" })));
    expect(emptyState()).not.toBeNull();
    await editor.change([{ type: "add", item: nodes[0] }]);
    expect(emptyState()).toBeNull();
  } finally {
    await editor.dispose();
  }
});

test("Agent 浮窗跟随画布选区并显示最新节点标题", async () => {
  const editor = await mountEditor("personal");
  try {
    await editor.dom.act(async () => {
      editor.dom.win.dispatchEvent(
        new editor.dom.win.KeyboardEvent("keydown", { key: "/", ctrlKey: true }),
      );
    });
    const composer = () => editor.view.container.querySelector(".agent-composer .tiptap");
    const nextFrame = () =>
      editor.dom.act(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
    expect(composer()).not.toBeNull();
    await editor.change([{ type: "select", id: "media", selected: true }]);
    await nextFrame();
    expect(composer()?.textContent).toContain("视频");
    const node = editor.snapshot().nodes.find(({ id }) => id === "media")!;
    await editor.change([
      {
        type: "replace",
        id: node.id,
        item: { ...node, data: { ...node.data, label: "最新视频" } },
      },
    ]);
    await nextFrame();
    expect(composer()?.textContent).toContain("最新视频");
    await editor.change([{ type: "select", id: "media", selected: false }]);
    await nextFrame();
    expect(composer()?.textContent).not.toContain("最新视频");
  } finally {
    await editor.dispose();
  }
});

test("协作评论跟随选中节点，冲突定位同步节点是否存在", async () => {
  const editor = await mountEditor("collaboration");
  try {
    const button = () =>
      editor.view.container.querySelector<HTMLButtonElement>('[aria-label="查看所选节点的评论"]');
    expect(button()?.disabled).toBe(true);
    await editor.change([{ type: "select", id: "media", selected: true }]);
    expect(button()?.disabled).toBe(false);
    await editor.dom.click(button());
    expect(
      editor.get.mock.calls.some(
        ([url, params]) => url.endsWith("/comments") && params?.nodeId === "media",
      ),
    ).toBe(true);
    expect(editor.snapshot().session?.collaboration?.hasNode("media")).toBe(true);
    await editor.change([{ type: "remove", id: "media" }]);
    expect(button()?.disabled).toBe(true);
    expect(editor.snapshot().session?.collaboration?.hasNode("media")).toBe(false);
  } finally {
    await editor.dispose();
  }
});

test("短剧资产列表显示最新节点标题并移除删除的素材", async () => {
  const editor = await mountEditor("personal", true);
  try {
    const card = () => editor.view.container.querySelector('[data-asset-id="media"]');
    expect(card()?.textContent).toContain("视频");
    const node = editor.snapshot().nodes.find(({ id }) => id === "media")!;
    await editor.change([
      {
        type: "replace",
        id: node.id,
        item: { ...node, data: { ...node.data, label: "短剧预告" } },
      },
    ]);
    expect(card()?.textContent).toContain("短剧预告");
    await editor.change([{ type: "remove", id: "media" }]);
    expect(card()).toBeNull();
  } finally {
    await editor.dispose();
  }
});
