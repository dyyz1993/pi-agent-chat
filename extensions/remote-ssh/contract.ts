/**
 * remote-ssh channel 契约 —— fork extensions/remote-ssh/contract.ts 的迁移。
 * 方法名与 app 侧 src/shared/constants/channel-methods.ts 的 REMOTE_SSH_METHODS
 * 逐一对账：getStatus / configure / disable / testConnection / smokeTest，
 * 事件：status。ChannelContract 从兼容层取（fork server-channel 同形搬运）。
 */

import type { ChannelContract } from "../_compat/channel.ts";
import type { RemoteSshConfigInput, RemoteSshStatus } from "./operations.ts";

export const REMOTE_SSH_CHANNEL_NAME = "remote-ssh";

export interface RemoteSshTestResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  status: RemoteSshStatus;
}

export interface RemoteSshSmokeResult {
  ok: boolean;
  steps: Array<{ name: string; ok: boolean; detail?: string }>;
  error?: string;
  status: RemoteSshStatus;
}

export interface RemoteSshChannelContract extends ChannelContract {
  methods: {
    getStatus: {
      params: Record<string, never>;
      return: RemoteSshStatus;
    };
    configure: {
      params: RemoteSshConfigInput & { persist?: boolean };
      return: RemoteSshStatus & { ok: boolean; error?: string };
    };
    disable: {
      params: { persist?: boolean };
      return: RemoteSshStatus & { ok: boolean; error?: string };
    };
    testConnection: {
      params: Partial<RemoteSshConfigInput> & { command?: string };
      return: RemoteSshTestResult;
    };
    smokeTest: {
      params: { subdir?: string; text?: string };
      return: RemoteSshSmokeResult;
    };
  };
  events: {
    status: RemoteSshStatus;
  };
}
