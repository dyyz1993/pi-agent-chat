# pi RPC contract diff: upstream-161 vs upstream-170

- upstream-161: @earendil-works/pi-coding-agent@1.6.1 (44 commands, 233 events)
- upstream-170: @earendil-works/pi-coding-agent@1.7.0 (44 commands, 233 events)

## Summary

- Supported on both: 24 (shape changed: 0)
- Only on upstream-161: 0 ()
- Only on upstream-170: 0 ()
- Event types: 14 on upstream-161, 14 on upstream-170; only upstream-161: -; only upstream-170: -

## Commands

| command | upstream-161 | upstream-170 | response shape |
|---|---|---|---|
| `abort` | ok | ok | same |
| `bash` | ok | ok | same |
| `clone` | ok | ok | same |
| `follow_up` | ok | ok | same |
| `fork` | rejected: Invalid entry ID for forking | rejected: Invalid entry ID for forking | - |
| `get_active_tools` | rejected: Unknown command: get_active_tools | rejected: Unknown command: get_active_tools | - |
| `get_available_models` | ok | ok | same |
| `get_available_thinking_levels` | ok | ok | same |
| `get_commands` | ok | ok | same |
| `get_context_usage` | rejected: Unknown command: get_context_usage | rejected: Unknown command: get_context_usage | - |
| `get_entries` | ok | ok | same |
| `get_fork_messages` | ok | ok | same |
| `get_full_messages` | rejected: Unknown command: get_full_messages | rejected: Unknown command: get_full_messages | - |
| `get_last_assistant_text` | ok | ok | same |
| `get_messages` | ok | ok | same |
| `get_queue` | rejected: Unknown command: get_queue | rejected: Unknown command: get_queue | - |
| `get_session_stats` | ok | ok | same |
| `get_state` | ok | ok | same |
| `get_system_prompt` | rejected: Unknown command: get_system_prompt | rejected: Unknown command: get_system_prompt | - |
| `get_tier_models` | rejected: Unknown command: get_tier_models | rejected: Unknown command: get_tier_models | - |
| `get_tools` | rejected: Unknown command: get_tools | rejected: Unknown command: get_tools | - |
| `get_tree` | ok | ok | same |
| `get_tree_with_leaf` | rejected: Unknown command: get_tree_with_leaf | rejected: Unknown command: get_tree_with_leaf | - |
| `new_session` | ok | ok | same |
| `prompt` | ok | ok | same |
| `set_auto_compaction` | ok | ok | same |
| `set_auto_retry` | ok | ok | same |
| `set_follow_up_mode` | ok | ok | same |
| `set_model` | ok | ok | same |
| `set_permission_mode` | rejected: Unknown command: set_permission_mode | rejected: Unknown command: set_permission_mode | - |
| `set_session_name` | ok | ok | same |
| `set_steering_mode` | ok | ok | same |
| `steer` | ok | ok | same |
| `switch_session` | ok | ok | same |

## Events

| event | upstream-161 count | upstream-170 count | shared shapes | shapes only on upstream-161 | shapes only on upstream-170 |
|---|---|---|---|---|---|
| `agent_end` | 5 | 5 | 4 | 0 | 0 |
| `agent_settled` | 5 | 5 | 1 | 0 | 0 |
| `agent_start` | 5 | 5 | 1 | 0 | 0 |
| `bash_execution_update` | 1 | 1 | 1 | 0 | 0 |
| `message_end` | 17 | 17 | 4 | 0 | 0 |
| `message_start` | 17 | 17 | 4 | 0 | 0 |
| `message_update` | 158 | 158 | 4 | 0 | 0 |
| `queue_update` | 4 | 4 | 3 | 0 | 0 |
| `session_info_changed` | 1 | 1 | 1 | 0 | 0 |
| `tool_execution_end` | 1 | 1 | 1 | 0 | 0 |
| `tool_execution_start` | 1 | 1 | 1 | 0 | 0 |
| `tool_execution_update` | 2 | 2 | 2 | 0 | 0 |
| `turn_end` | 8 | 8 | 3 | 0 | 0 |
| `turn_start` | 8 | 8 | 1 | 0 | 0 |

## Channel probes (read-only methods)

| channel.method | upstream-161 | upstream-170 | reply shape |
|---|---|---|---|
| `file-review.review.live` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `file-review.review.history` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `file-review.review.summary` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `file-review.review.fileHistory` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `file-review.review.pending` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `file-review.review.approvals` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `file-snapshot.snapshot.list` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `file-snapshot.snapshot.get` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `file-snapshot.snapshot.stats` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `bash.list` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `hooks.hooks.getLog` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `hooks.hooks.getConfig` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `hooks.hooks.getStatus` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `hooks.hooks.getSkippedRules` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `lsp.getStatus` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `lsp.getActiveLanguages` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `learning.learning.getSnapshot` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `learning.learning.listCandidates` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `learning.learning.memory.list` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `learning.learning.memory.getStatus` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `goal.getStatus` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `goal.getPendingContract` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `goal.getTaskReport` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `goal.getTriggerHistory` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `rules-engine.getSnapshot` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `coordinator.session_delegate_list` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `remote-ssh.getStatus` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `loop-scheduler.list` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |
| `loop-scheduler.getStatus` | no reply (not registered by any loaded extension (bridge hello)) | no reply (not registered by any loaded extension (bridge hello)) | - |

## Event sequence by step

| step | upstream-161 | upstream-170 |
|---|---|---|
| session_name | session_info_changed | session_info_changed |
| text_turn | agent_start turn_start message_start message_end message_start message_end message_start message_update×6 message_end turn_end agent_end agent_settled | agent_start turn_start message_start message_end message_start message_end message_start message_update×6 message_end turn_end agent_end agent_settled |
| tool_turn | agent_start turn_start message_start message_end message_start message_update×3 message_end tool_execution_start tool_execution_update×2 tool_execution_end message_start message_end turn_end turn_start message_start message_update×10 message_end turn_end agent_end agent_settled | agent_start turn_start message_start message_end message_start message_update×3 message_end tool_execution_start tool_execution_update×2 tool_execution_end message_start message_end turn_end turn_start message_start message_update×10 message_end turn_end agent_end agent_settled |
| follow_up_while_streaming | agent_start turn_start message_start message_end message_start message_update×2 queue_update message_update×60 message_end turn_end turn_start queue_update message_start message_end message_start message_update×6 message_end turn_end agent_end agent_settled | agent_start turn_start message_start message_end message_start message_update×2 queue_update message_update×60 message_end turn_end turn_start queue_update message_start message_end message_start message_update×6 message_end turn_end agent_end agent_settled |
| steer_while_streaming | agent_start turn_start message_start message_end message_start message_update×2 queue_update message_update×60 message_end turn_end turn_start queue_update message_start message_end message_start message_update×6 message_end turn_end agent_end agent_settled | agent_start turn_start message_start message_end message_start message_update×2 queue_update message_update×60 message_end turn_end turn_start queue_update message_start message_end message_start message_update×6 message_end turn_end agent_end agent_settled |
| abort_while_streaming | agent_start turn_start message_start message_end message_start message_update×3 message_end turn_end agent_end agent_settled | agent_start turn_start message_start message_end message_start message_update×3 message_end turn_end agent_end agent_settled |
| direct_bash | bash_execution_update | bash_execution_update |

