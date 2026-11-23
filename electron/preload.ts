import { contextBridge, ipcRenderer } from "electron";
import type {
  ActivityListInput,
  AgentCancelActionInput,
  AgentListActionsInput,
  AgentSubmitActionInput,
  ApprovalsDecideInput,
  ConversationCreateInput,
  ConversationGetInput,
  IpcChannel,
  MessageSendInput,
  NexusBridge,
  ScreenAnalyzeInput,
  ScreenCompareInput,
  ScreenGetCaptureInput,
  ScreenGetImageDataUrlInput,
  ScreenListCapturesInput,
  SettingsUpdateInput,
  SystemSetAlwaysOnTopInput,
  TaskCancelInput,
  TaskGetInput,
  TaskRunInput,
  VisionExecuteActionInput,
  VisionListInteractionsInput,
} from "../shared/types/ipc";

/**
 * Secure preload bridge.
 *
 * Runs with `contextIsolation: true` and `nodeIntegration: false` (see
 * electron/main.ts). It exposes exactly one global, `window.nexus`, shaped
 * by the `NexusBridge` type in shared/types/ipc.ts. Every call is routed
 * through `ipcRenderer.invoke` to a channel the main process explicitly
 * registered in electron/ipc/handlers.ts.
 *
 * The renderer gets no reference to `ipcRenderer`, `require`, `process`,
 * the filesystem, or a shell — only these specific, typed async methods.
 *
 * The channel names below are intentionally duplicated as literals
 * (instead of importing the `IpcChannels` value from shared/types/ipc)
 * because Electron's sandboxed preload module loader cannot resolve a
 * `require()` of an arbitrary project-relative file outside node_modules.
 * `IpcChannel` keeps this list type-checked against the same source of
 * truth at compile time, so the two can't silently drift.
 */
const Channels = {
  SystemGetStatus: "system:getStatus",
  SystemSetAlwaysOnTop: "system:setAlwaysOnTop",
  SettingsGet: "settings:get",
  SettingsUpdate: "settings:update",
  TasksList: "tasks:list",
  TasksGet: "tasks:get",
  TasksRun: "tasks:run",
  TasksCancel: "tasks:cancel",
  ActivityList: "activity:list",
  ApprovalsListPending: "approvals:listPending",
  ApprovalsDecide: "approvals:decide",
  ConversationsList: "conversations:list",
  ConversationsCreate: "conversations:create",
  ConversationsGet: "conversations:get",
  MessagesSend: "messages:send",
  AiGetStatus: "ai:getStatus",
  AgentGetStatus: "agent:getStatus",
  AgentStart: "agent:start",
  AgentStop: "agent:stop",
  AgentEmergencyStop: "agent:emergencyStop",
  AgentListActions: "agent:listActions",
  AgentSubmitAction: "agent:submitAction",
  AgentCancelAction: "agent:cancelAction",
  MemoryList: "memory:list",
  ScreenListCaptures: "screen:listCaptures",
  ScreenGetCapture: "screen:getCapture",
  ScreenGetImageDataUrl: "screen:getImageDataUrl",
  ScreenAnalyze: "screen:analyze",
  ScreenCompare: "screen:compare",
  VisionExecuteAction: "vision:executeAction",
  VisionListInteractions: "vision:listInteractions",
} as const satisfies Record<string, IpcChannel>;

const nexusBridge: NexusBridge = {
  system: {
    getStatus: () => ipcRenderer.invoke(Channels.SystemGetStatus),
    setAlwaysOnTop: (input: SystemSetAlwaysOnTopInput) =>
      ipcRenderer.invoke(Channels.SystemSetAlwaysOnTop, input),
  },
  settings: {
    get: () => ipcRenderer.invoke(Channels.SettingsGet),
    update: (input: SettingsUpdateInput) =>
      ipcRenderer.invoke(Channels.SettingsUpdate, input),
  },
  tasks: {
    list: () => ipcRenderer.invoke(Channels.TasksList),
    get: (input: TaskGetInput) => ipcRenderer.invoke(Channels.TasksGet, input),
    run: (input: TaskRunInput) => ipcRenderer.invoke(Channels.TasksRun, input),
    cancel: (input: TaskCancelInput) => ipcRenderer.invoke(Channels.TasksCancel, input),
  },
  activity: {
    list: (input?: ActivityListInput) =>
      ipcRenderer.invoke(Channels.ActivityList, input),
  },
  approvals: {
    listPending: () => ipcRenderer.invoke(Channels.ApprovalsListPending),
    decide: (input: ApprovalsDecideInput) => ipcRenderer.invoke(Channels.ApprovalsDecide, input),
  },
  conversations: {
    list: () => ipcRenderer.invoke(Channels.ConversationsList),
    create: (input?: ConversationCreateInput) =>
      ipcRenderer.invoke(Channels.ConversationsCreate, input),
    get: (input: ConversationGetInput) => ipcRenderer.invoke(Channels.ConversationsGet, input),
  },
  messages: {
    send: (input: MessageSendInput) => ipcRenderer.invoke(Channels.MessagesSend, input),
  },
  ai: {
    getStatus: () => ipcRenderer.invoke(Channels.AiGetStatus),
  },
  agent: {
    getStatus: () => ipcRenderer.invoke(Channels.AgentGetStatus),
    start: () => ipcRenderer.invoke(Channels.AgentStart),
    stop: () => ipcRenderer.invoke(Channels.AgentStop),
    emergencyStop: () => ipcRenderer.invoke(Channels.AgentEmergencyStop),
    listActions: (input?: AgentListActionsInput) => ipcRenderer.invoke(Channels.AgentListActions, input),
    submitAction: (input: AgentSubmitActionInput) => ipcRenderer.invoke(Channels.AgentSubmitAction, input),
    cancelAction: (input: AgentCancelActionInput) => ipcRenderer.invoke(Channels.AgentCancelAction, input),
  },
  memory: {
    list: () => ipcRenderer.invoke(Channels.MemoryList),
  },
  screen: {
    listCaptures: (input?: ScreenListCapturesInput) => ipcRenderer.invoke(Channels.ScreenListCaptures, input),
    getCapture: (input: ScreenGetCaptureInput) => ipcRenderer.invoke(Channels.ScreenGetCapture, input),
    getImageDataUrl: (input: ScreenGetImageDataUrlInput) => ipcRenderer.invoke(Channels.ScreenGetImageDataUrl, input),
    analyze: (input: ScreenAnalyzeInput) => ipcRenderer.invoke(Channels.ScreenAnalyze, input),
    compare: (input: ScreenCompareInput) => ipcRenderer.invoke(Channels.ScreenCompare, input),
  },
  vision: {
    executeAction: (input: VisionExecuteActionInput) => ipcRenderer.invoke(Channels.VisionExecuteAction, input),
    listInteractions: (input?: VisionListInteractionsInput) => ipcRenderer.invoke(Channels.VisionListInteractions, input),
  },
};

contextBridge.exposeInMainWorld("nexus", nexusBridge);
