/** Realtime client for the hub WebSocket: typed topics, seq tracking, reconnect and resync */
export const PACKAGE_NAME = '@cassidys/realtime' as const;

export {
  RealtimeClient,
  type RealtimeClientOptions,
  type EventHandler,
  type ClientStatus,
  type MinimalWebSocket,
  type WebSocketFactory,
} from './client';
