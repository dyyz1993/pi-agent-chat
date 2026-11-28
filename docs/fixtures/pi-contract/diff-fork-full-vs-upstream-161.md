# pi RPC contract diff: fork vs upstream

- fork: @dyyz1993/pi-coding-agent@0.78.14 (44 commands, 335 events)
- upstream: @earendil-works/pi-coding-agent@1.6.1 (44 commands, 233 events)

## Summary

- Supported on both: 22 (shape changed: 8)
- Only on fork: 9 (get_active_tools, get_context_usage, get_full_messages, get_queue, get_system_prompt, get_tier_models, get_tools, get_tree_with_leaf, set_permission_mode)
- Only on upstream: 2 (get_available_thinking_levels, get_entries)
- Event types: 15 on fork, 14 on upstream; only fork: channel_data, custom_entry, extension_ui_request, ready; only upstream: agent_settled, bash_execution_update, tool_execution_update

## Commands

| command | fork | upstream | response shape |
|---|---|---|---|
| `abort` | ok | ok | same |
| `bash` | ok | ok | same |
| `clone` | ok | ok | same |
| `follow_up` | ok | ok | DIFFERENT |
| `fork` | rejected: Invalid entry ID for forking | rejected: Invalid entry ID for forking | - |
| `get_active_tools` | ok | rejected: Unknown command: get_active_tools | - |
| `get_available_models` | ok | ok | same |
| `get_available_thinking_levels` | rejected: Unknown command: get_available_thinking_levels | ok | - |
| `get_commands` | ok | ok | DIFFERENT |
| `get_context_usage` | ok | rejected: Unknown command: get_context_usage | - |
| `get_entries` | rejected: Unknown command: get_entries | ok | - |
| `get_fork_messages` | ok | ok | same |
| `get_full_messages` | ok | rejected: Unknown command: get_full_messages | - |
| `get_last_assistant_text` | ok | ok | same |
| `get_messages` | ok | ok | DIFFERENT |
| `get_queue` | ok | rejected: Unknown command: get_queue | - |
| `get_session_stats` | ok | ok | DIFFERENT |
| `get_state` | ok | ok | DIFFERENT |
| `get_system_prompt` | ok | rejected: Unknown command: get_system_prompt | - |
| `get_tier_models` | ok | rejected: Unknown command: get_tier_models | - |
| `get_tools` | ok | rejected: Unknown command: get_tools | - |
| `get_tree` | ok | ok | DIFFERENT |
| `get_tree_with_leaf` | ok | rejected: Unknown command: get_tree_with_leaf | - |
| `new_session` | ok | ok | same |
| `prompt` | ok | ok | DIFFERENT |
| `set_auto_compaction` | ok | ok | same |
| `set_auto_retry` | ok | ok | same |
| `set_follow_up_mode` | ok | ok | same |
| `set_model` | ok | ok | same |
| `set_permission_mode` | ok | rejected: Unknown command: set_permission_mode | - |
| `set_session_name` | ok | ok | same |
| `set_steering_mode` | ok | ok | same |
| `steer` | ok | ok | DIFFERENT |
| `switch_session` | ok | ok | same |

### Shape differences on shared commands

**`follow_up`**

- fork: `{command:"follow_up",id:string,success:boolean,type:"response"}`
- upstream: `{command:"follow_up",data:{disposition:string},id:string,success:boolean,type:"response"}`

**`get_commands`**

- fork: `{command:"get_commands",data:{commands:[{description:string,name:"compact-force",source:"extension",sourceInfo:{origin:string,path:string,scope:string,source:"cli"}}|{description:string,name:"file-time-status",source:"extension",sourceInfo:{origin:string,path:string,scope:string,source:"cli"}}|{description:string,name:"goal",source:"extension",sourceInfo:{origin:string,path:string,scope:string,source:"cli"}}|{description:string,name:"learning",source:"extension",sourceInfo:{origin:string,path:string,scope:string,source:"cli"}}|{description:string,name:"loops",source:"extension",sourceInfo:{origin:string,path:string,scope:string,source:"cli"}}|{description:string,name:"lsp-status",source:"extension",sourceInfo:{origin:string,path:string,scope:string,source:"cli"}}|{description:string,name:"lsp",source:"extension",sourceInfo:{origin:string,path:string,scope:string,source:"cli"}}|{descript…`
- upstream: `{command:"get_commands",data:{commands:[{description:string,name:"skill:1password",source:"skill",sourceInfo:{baseDir:string,origin:string,path:string,scope:string,source:"auto"}}|{description:string,name:"skill:agent-browser",source:"skill",sourceInfo:{baseDir:string,origin:string,path:string,scope:string,source:"auto"}}|{description:string,name:"skill:self-reflection",source:"skill",sourceInfo:{baseDir:string,origin:string,path:string,scope:string,source:"auto"}}|{description:string,name:"skill:agent-test-harness",source:"skill",sourceInfo:{baseDir:string,origin:string,path:string,scope:string,source:"auto"}}|{description:string,name:"skill:ai-social-media-content",source:"skill",sourceInfo:{baseDir:string,origin:string,path:string,scope:string,source:"auto"}}|{description:string,name:"skill:ai-voice-cloning",source:"skill",sourceInfo:{baseDir:string,origin:string,path:string,scope:st…`

**`get_messages`**

- fork: `{command:"get_messages",data:{messages:[{content:[{text:string,type:"text"}],role:"user",timestamp:number}|{content:string,customType:"rules-engine",display:boolean,role:"custom",timestamp:number}|{api:"openai-completions",content:[{text:string,type:"text"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"stop",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}}]},id:string,success:boolean,type:"response"}`
- upstream: `{command:"get_messages",data:{messages:[{content:string,role:"system",sections:{cwd:string,docs:string,preamble:string,project_context:string,rules:string,skills:string,tools:string},timestamp:number,toolsAdded:[{constrainedSampling:{strict:string,type:"json_schema"},description:string,name:"read",parameters:{properties:{limit:{..},offset:{..},path:{..}},required:[string],type:"object"}}|{constrainedSampling:{strict:string,type:"json_schema"},description:string,name:"bash",parameters:{properties:{command:{..},timeout:{..}},required:[string],type:"object"}}|{constrainedSampling:{strict:string,type:"json_schema"},description:string,name:"edit",parameters:{properties:{edits:{..},path:{..}},required:[string],type:"object"}}|{constrainedSampling:{strict:string,type:"json_schema"},description:string,name:"write",parameters:{properties:{content:{..},path:{..}},required:[string],type:"object"}}…`

**`get_session_stats`**

- fork: `{command:"get_session_stats",data:{assistantMessages:number,contextUsage:{breakdown:[{estimated:boolean,id:string,label:string,source:"core",tokens:number}|{estimated:boolean,id:string,label:string,source:"extension",tokens:number}],contextWindow:number,percent:number,providerRequest:{api:"openai-completions",modelId:string,payloadChars:number,payloadTokens:number,provider:"mock",sections:[{chars:number,id:string,label:string,tokens:number}|{chars:number,count:number,id:string,label:string,tokens:number}],timestamp:string,toolDefinitions:[{chars:number,name:"pi_goal_submit_contract",tokens:number}|{chars:number,name:"subagent",tokens:number}|{chars:number,name:"session_delegate",tokens:number}|{chars:number,name:"bash",tokens:number}|{chars:number,name:"get_background_process",tokens:number}|{chars:number,name:"pi_goal_request_authority_amendment",tokens:number}|{chars:number,name:"ask-…`
- upstream: `{command:"get_session_stats",data:{assistantMessages:number,contextUsage:{contextWindow:number,percent:number,tokens:number},cost:number,sessionFile:string,sessionId:string,tokens:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},toolCalls:number,toolResults:number,totalMessages:number,userMessages:number},id:string,success:boolean,type:"response"}`

**`get_state`**

- fork: `{command:"get_state",data:{autoCompactionEnabled:boolean,followUpMode:string,isCompacting:boolean,isStreaming:boolean,messageCount:number,model:{api:"openai-completions",baseUrl:string,contextWindow:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number},id:string,input:[string],maxTokens:number,name:"Mock Model",provider:"mock",reasoning:boolean},pendingMessageCount:number,pendingUIRequests:[],permissionMode:string,sessionFile:string,sessionId:string,steeringMode:string,thinkingLevel:string},id:string,success:boolean,type:"response"}`
- upstream: `{command:"get_state",data:{autoCompactionEnabled:boolean,followUpMode:string,isCompacting:boolean,isStreaming:boolean,messageCount:number,model:{api:"openai-completions",baseUrl:string,contextWindow:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number},id:string,input:[string],maxTokens:number,name:"Mock Model",provider:"mock",reasoning:boolean},pendingMessageCount:number,sessionFile:string,sessionId:string,steeringMode:string,thinkingLevel:string},id:string,success:boolean,type:"response"}`

**`get_tree`**

- fork: `{command:"get_tree",data:{entries:[{id:string,parentId:null,type:"model_change"}|{id:string,parentId:string,type:"system_event"}|{id:string,parentId:string,type:"thinking_level_change"}|{id:string,parentId:string,type:"model_change"}|{id:string,parentId:string,type:"session_info"}|{id:string,label:string,parentId:string,type:"custom"}|{id:string,label:string,parentId:string,type:"message"}|{id:string,label:string,parentId:string,type:"custom_message"}]},id:string,success:boolean,type:"response"}`
- upstream: `{command:"get_tree",data:{leafId:string,tree:[{children:[{children:[{children:[{..}],entry:{..}}],entry:{id:string,parentId:string,thinkingLevel:string,timestamp:string,type:"thinking_level_change"}}],entry:{id:string,modelId:string,parentId:null,provider:"mock",timestamp:string,type:"model_change"}}]},id:string,success:boolean,type:"response"}`

**`prompt`**

- fork: `{command:"prompt",id:string,success:boolean,type:"response"}`
- upstream: `{command:"prompt",data:{disposition:string},id:string,success:boolean,type:"response"}`

**`steer`**

- fork: `{command:"steer",id:string,success:boolean,type:"response"}`
- upstream: `{command:"steer",data:{disposition:string},id:string,success:boolean,type:"response"}`

## Events

| event | fork count | upstream count | shared shapes | shapes only on fork | shapes only on upstream |
|---|---|---|---|---|---|
| `agent_end` | 5 | 5 | 0 | 4 | 4 |
| `agent_settled` | 0 | 5 | 0 | 0 | 1 |
| `agent_start` | 5 | 5 | 1 | 0 | 0 |
| `bash_execution_update` | 0 | 1 | 0 | 0 | 1 |
| `channel_data` | 61 | 0 | 0 | 4 | 0 |
| `custom_entry` | 15 | 0 | 0 | 4 | 0 |
| `extension_ui_request` | 32 | 0 | 0 | 3 | 0 |
| `message_end` | 17 | 17 | 0 | 4 | 4 |
| `message_start` | 17 | 17 | 1 | 3 | 3 |
| `message_update` | 159 | 158 | 0 | 4 | 4 |
| `queue_update` | 4 | 4 | 3 | 0 | 0 |
| `ready` | 1 | 0 | 0 | 1 | 0 |
| `session_info_changed` | 1 | 1 | 1 | 0 | 0 |
| `tool_execution_end` | 1 | 1 | 0 | 1 | 1 |
| `tool_execution_start` | 1 | 1 | 0 | 1 | 1 |
| `tool_execution_update` | 0 | 2 | 0 | 0 | 2 |
| `turn_end` | 8 | 8 | 0 | 3 | 3 |
| `turn_start` | 8 | 8 | 1 | 0 | 0 |

### Event shape differences

**`agent_end`**

- fork: `{messages:[{content:[{text:string,type:"text"}],role:"user",timestamp:number}|{content:string,customType:"rules-engine",display:boolean,role:"custom",timestamp:number}|{api:"openai-completions",content:[{text:string,type:"text"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"stop",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}}],type:"agent_end",willRetry:boolean}`
- fork: `{messages:[{content:[{text:string,type:"text"}],role:"user",timestamp:number}|{api:"openai-completions",content:[{arguments:{command:"echo mock-tool-ran"},id:string,name:"bash",type:"toolCall"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"toolUse",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}}|{content:[{text:string,type:"text"}],details:{},isError:boolean,role:"toolResult",timestamp:number,toolCallId:string,toolName:string}|{api:"openai-completions",content:[{text:string,type:"text"}],model:string,provider:"mock",respo…`
- fork: `{messages:[{content:[{text:string,type:"text"}],role:"user",timestamp:number}|{api:"openai-completions",content:[{text:string,type:"text"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"stop",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}}],type:"agent_end",willRetry:boolean}`
- fork: `{messages:[{content:[{text:string,type:"text"}],role:"user",timestamp:number}|{api:"openai-completions",content:[{text:string,type:"text"}],errorMessage:string,model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"aborted",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}}],type:"agent_end",willRetry:boolean}`
- upstream: `{messages:[{content:string,role:"system",sections:{cwd:string,docs:string,preamble:string,project_context:string,rules:string,skills:string,tools:string},timestamp:number,toolsAdded:[{constrainedSampling:{strict:string,type:"json_schema"},description:string,name:"read",parameters:{properties:{limit:{description:string,type:"number"},offset:{description:string,type:"number"},path:{description:string,type:"string"}},required:[string],type:"object"}}|{constrainedSampling:{strict:string,type:"json_schema"},description:string,name:"bash",parameters:{properties:{command:{description:string,type:"string"},timeout:{description:string,type:"number"}},required:[string],type:"object"}}|{constrainedSam…`
- upstream: `{messages:[{content:[{text:string,type:"text"}],role:"user",timestamp:number}|{api:"openai-completions",content:[{arguments:{command:"echo mock-tool-ran"},id:string,name:"bash",type:"toolCall"}],durationMs:number,model:string,provider:"mock",rawStopReason:string,responseId:string,role:"assistant",stopReason:"toolUse",thinkingLevel:string,timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number,totalFromProvider:boolean},input:number,output:number,reasoning:number,totalTokens:number}}|{content:[{text:string,type:"text"}],durationMs:number,isError:boolean,role:"toolResult",timestamp:number,toolCallId:string,too…`
- upstream: `{messages:[{content:[{text:string,type:"text"}],role:"user",timestamp:number}|{api:"openai-completions",content:[{text:string,type:"text"}],durationMs:number,model:string,provider:"mock",rawStopReason:string,responseId:string,role:"assistant",stopReason:"stop",thinkingLevel:string,timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number,totalFromProvider:boolean},input:number,output:number,reasoning:number,totalTokens:number}}],type:"agent_end",willRetry:boolean}`
- upstream: `{messages:[{content:[{text:string,type:"text"}],role:"user",timestamp:number}|{api:"openai-completions",content:[{text:string,type:"text"}],durationMs:number,errorMessage:string,model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"aborted",thinkingLevel:string,timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}}],type:"agent_end",willRetry:boolean}`

**`message_end`**

- fork: `{entryId:string,message:{content:[{text:string,type:"text"}],role:"user",timestamp:number},type:"message_end"}`
- fork: `{entryId:string,message:{content:string,customType:"rules-engine",display:boolean,role:"custom",timestamp:number},type:"message_end"}`
- fork: `{entryId:string,message:{api:"openai-completions",content:[{text:string,type:"text"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"stop",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}},type:"message_end"}`
- fork: `{entryId:string,message:{api:"openai-completions",content:[{arguments:{command:"echo mock-tool-ran"},id:string,name:"bash",type:"toolCall"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"toolUse",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}},type:"message_end"}`
- upstream: `{message:{content:string,role:"system",sections:{cwd:string,docs:string,preamble:string,project_context:string,rules:string,skills:string,tools:string},timestamp:number,toolsAdded:[{constrainedSampling:{strict:string,type:"json_schema"},description:string,name:"read",parameters:{properties:{limit:{description:string,type:"number"},offset:{description:string,type:"number"},path:{description:string,type:"string"}},required:[string],type:"object"}}|{constrainedSampling:{strict:string,type:"json_schema"},description:string,name:"bash",parameters:{properties:{command:{description:string,type:"string"},timeout:{description:string,type:"number"}},required:[string],type:"object"}}|{constrainedSampl…`
- upstream: `{message:{content:[{text:string,type:"text"}],role:"user",timestamp:number},type:"message_end"}`
- upstream: `{message:{api:"openai-completions",content:[{text:string,type:"text"}],durationMs:number,model:string,provider:"mock",rawStopReason:string,responseId:string,role:"assistant",stopReason:"stop",thinkingLevel:string,timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number,totalFromProvider:boolean},input:number,output:number,reasoning:number,totalTokens:number}},type:"message_end"}`
- upstream: `{message:{api:"openai-completions",content:[{arguments:{command:"echo mock-tool-ran"},id:string,name:"bash",type:"toolCall"}],durationMs:number,model:string,provider:"mock",rawStopReason:string,responseId:string,role:"assistant",stopReason:"toolUse",thinkingLevel:string,timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number,totalFromProvider:boolean},input:number,output:number,reasoning:number,totalTokens:number}},type:"message_end"}`

**`message_start`**

- fork: `{message:{content:string,customType:"rules-engine",display:boolean,role:"custom",timestamp:number},type:"message_start"}`
- fork: `{message:{api:"openai-completions",content:[],model:string,provider:"mock",role:"assistant",stopReason:"stop",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}},type:"message_start"}`
- fork: `{message:{content:[{text:string,type:"text"}],details:{},isError:boolean,role:"toolResult",timestamp:number,toolCallId:string,toolName:string},type:"message_start"}`
- upstream: `{message:{content:string,role:"system",sections:{cwd:string,docs:string,preamble:string,project_context:string,rules:string,skills:string,tools:string},timestamp:number,toolsAdded:[{constrainedSampling:{strict:string,type:"json_schema"},description:string,name:"read",parameters:{properties:{limit:{description:string,type:"number"},offset:{description:string,type:"number"},path:{description:string,type:"string"}},required:[string],type:"object"}}|{constrainedSampling:{strict:string,type:"json_schema"},description:string,name:"bash",parameters:{properties:{command:{description:string,type:"string"},timeout:{description:string,type:"number"}},required:[string],type:"object"}}|{constrainedSampl…`
- upstream: `{message:{api:"openai-completions",content:[],model:string,provider:"mock",role:"assistant",stopReason:"pending",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}},type:"message_start"}`
- upstream: `{message:{content:[{text:string,type:"text"}],durationMs:number,isError:boolean,role:"toolResult",timestamp:number,toolCallId:string,toolName:string},type:"message_start"}`

**`message_update`**

- fork: `{assistantMessageEvent:{contentIndex:number,partial:{api:"openai-completions",content:[{text:string,type:"text"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"stop",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}},type:"text_start"},message:{api:"openai-completions",content:[{text:string,type:"text"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"stop",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},in…`
- fork: `{assistantMessageEvent:{contentIndex:number,delta:string,partial:{api:"openai-completions",content:[{text:string,type:"text"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"stop",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}},type:"text_delta"},message:{api:"openai-completions",content:[{text:string,type:"text"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"stop",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,tot…`
- fork: `{assistantMessageEvent:{content:string,contentIndex:number,partial:{api:"openai-completions",content:[{text:string,type:"text"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"stop",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}},type:"text_end"},message:{api:"openai-completions",content:[{text:string,type:"text"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"stop",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,tot…`
- fork: `{assistantMessageEvent:{contentIndex:number,partial:{api:"openai-completions",content:[{arguments:{command:"echo mock-tool-ran"},id:string,name:"bash",type:"toolCall"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"toolUse",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}},type:"toolcall_start"},message:{api:"openai-completions",content:[{arguments:{command:"echo mock-tool-ran"},id:string,name:"bash",type:"toolCall"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"toolUse",timestamp:number,usage:…`
- upstream: `{assistantMessageEvent:{contentIndex:number,type:"text_start"},type:"message_update",usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number,totalFromProvider:boolean},input:number,output:number,reasoning:number,totalTokens:number}}`
- upstream: `{assistantMessageEvent:{contentIndex:number,delta:string,type:"text_delta"},type:"message_update",usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number,totalFromProvider:boolean},input:number,output:number,reasoning:number,totalTokens:number}}`
- upstream: `{assistantMessageEvent:{content:string,contentIndex:number,type:"text_end"},type:"message_update",usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number,totalFromProvider:boolean},input:number,output:number,reasoning:number,totalTokens:number}}`
- upstream: `{assistantMessageEvent:{contentIndex:number,id:string,toolName:string,type:"toolcall_start"},type:"message_update",usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number,totalFromProvider:boolean},input:number,output:number,reasoning:number,totalTokens:number}}`

**`tool_execution_end`**

- fork: `{durationMs:number,isError:boolean,result:{content:[{text:string,type:"text"}],details:{}},timestamp:number,toolCallId:string,toolName:string,type:"tool_execution_end"}`
- upstream: `{durationMs:number,isError:boolean,result:{content:[{text:string,type:"text"}],structuredContent:{exit_code:number,output:string,truncated:boolean,wall_time_seconds:number}},toolCallId:string,toolName:string,type:"tool_execution_end"}`

**`tool_execution_start`**

- fork: `{args:{command:"echo mock-tool-ran"},timestamp:number,toolCallId:string,toolName:string,type:"tool_execution_start"}`
- upstream: `{args:{command:"echo mock-tool-ran"},toolCallId:string,toolName:string,type:"tool_execution_start"}`

**`turn_end`**

- fork: `{message:{api:"openai-completions",content:[{text:string,type:"text"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"stop",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}},toolResults:[],type:"turn_end"}`
- fork: `{message:{api:"openai-completions",content:[{arguments:{command:"echo mock-tool-ran"},id:string,name:"bash",type:"toolCall"}],model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"toolUse",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}},toolResults:[{content:[{text:string,type:"text"}],details:{},isError:boolean,role:"toolResult",timestamp:number,toolCallId:string,toolName:string}],type:"turn_end"}`
- fork: `{message:{api:"openai-completions",content:[{text:string,type:"text"}],errorMessage:string,model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"aborted",timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}},toolResults:[],type:"turn_end"}`
- upstream: `{message:{api:"openai-completions",content:[{text:string,type:"text"}],durationMs:number,model:string,provider:"mock",rawStopReason:string,responseId:string,role:"assistant",stopReason:"stop",thinkingLevel:string,timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number,totalFromProvider:boolean},input:number,output:number,reasoning:number,totalTokens:number}},toolResults:[],type:"turn_end"}`
- upstream: `{message:{api:"openai-completions",content:[{arguments:{command:"echo mock-tool-ran"},id:string,name:"bash",type:"toolCall"}],durationMs:number,model:string,provider:"mock",rawStopReason:string,responseId:string,role:"assistant",stopReason:"toolUse",thinkingLevel:string,timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number,totalFromProvider:boolean},input:number,output:number,reasoning:number,totalTokens:number}},toolResults:[{content:[{text:string,type:"text"}],durationMs:number,isError:boolean,role:"toolResult",timestamp:number,toolCallId:string,toolName:string}],type:"turn_end"}`
- upstream: `{message:{api:"openai-completions",content:[{text:string,type:"text"}],durationMs:number,errorMessage:string,model:string,provider:"mock",responseId:string,role:"assistant",stopReason:"aborted",thinkingLevel:string,timestamp:number,usage:{cacheRead:number,cacheWrite:number,cost:{cacheRead:number,cacheWrite:number,input:number,output:number,total:number},input:number,output:number,totalTokens:number}},toolResults:[],type:"turn_end"}`

## Channel probes (read-only methods)

| channel.method | fork | upstream | reply shape |
|---|---|---|---|
| `file-review.review.live` | replied | no reply (no channel reply within 1500ms) | - |
| `file-review.review.history` | replied | no reply (no channel reply within 1500ms) | - |
| `file-review.review.summary` | replied | no reply (no channel reply within 1500ms) | - |
| `file-review.review.fileHistory` | replied | no reply (no channel reply within 1500ms) | - |
| `file-review.review.pending` | replied | no reply (no channel reply within 1500ms) | - |
| `file-review.review.approvals` | replied | no reply (no channel reply within 1500ms) | - |
| `file-snapshot.snapshot.list` | replied | no reply (no channel reply within 1500ms) | - |
| `file-snapshot.snapshot.get` | replied | no reply (no channel reply within 1500ms) | - |
| `file-snapshot.snapshot.stats` | replied | no reply (no channel reply within 1500ms) | - |
| `bash-ext.list` | no reply (no channel reply within 1500ms) | no reply (no channel reply within 1500ms) | - |
| `hooks-engine.hooks.getLog` | no reply (no channel reply within 1500ms) | no reply (no channel reply within 1500ms) | - |
| `hooks-engine.hooks.getConfig` | no reply (no channel reply within 1500ms) | no reply (no channel reply within 1500ms) | - |
| `hooks-engine.hooks.getStatus` | no reply (no channel reply within 1500ms) | no reply (no channel reply within 1500ms) | - |
| `hooks-engine.hooks.getSkippedRules` | no reply (no channel reply within 1500ms) | no reply (no channel reply within 1500ms) | - |
| `lsp.getStatus` | replied | no reply (no channel reply within 1500ms) | - |
| `lsp.getActiveLanguages` | replied | no reply (no channel reply within 1500ms) | - |
| `memory.learning.memory.list` | no reply (no channel reply within 1500ms) | no reply (no channel reply within 1500ms) | - |
| `memory.learning.memory.getStatus` | no reply (no channel reply within 1500ms) | no reply (no channel reply within 1500ms) | - |
| `learning.learning.getSnapshot` | replied | no reply (no channel reply within 1500ms) | - |
| `learning.learning.listCandidates` | replied | no reply (no channel reply within 1500ms) | - |
| `goal.getStatus` | replied | no reply (no channel reply within 1500ms) | - |
| `goal.getPendingContract` | replied | no reply (no channel reply within 1500ms) | - |
| `goal.getTaskReport` | replied | no reply (no channel reply within 1500ms) | - |
| `goal.getTriggerHistory` | replied | no reply (no channel reply within 1500ms) | - |
| `goal.checkToolStatus` | error: channelName or toolName is required | no reply (no channel reply within 1500ms) | - |
| `rules-engine.getSnapshot` | replied | no reply (no channel reply within 1500ms) | - |
| `coordinator.session_delegate_list` | replied | no reply (no channel reply within 1500ms) | - |
| `remote-ssh.getStatus` | replied | no reply (no channel reply within 1500ms) | - |
| `loop-scheduler.list` | replied | no reply (no channel reply within 1500ms) | - |
| `loop-scheduler.getStatus` | replied | no reply (no channel reply within 1500ms) | - |

## Event sequence by step

| step | fork | upstream |
|---|---|---|
| boot | channel_data extension_ui_request channel_data extension_ui_request channel_data extension_ui_request channel_data ready | - |
| set_model | custom_entry | - |
| session_name | session_info_changed | session_info_changed |
| text_turn | custom_entry extension_ui_request custom_entry channel_data×2 custom_entry channel_data×3 agent_start turn_start message_start message_end message_start message_end channel_data message_start message_update×6 message_end channel_data turn_end agent_end channel_data extension_ui_request | agent_start turn_start message_start message_end message_start message_end message_start message_update×6 message_end turn_end agent_end agent_settled |
| tool_turn | custom_entry extension_ui_request custom_entry channel_data×2 agent_start turn_start message_start message_end message_start message_update×3 message_end tool_execution_start tool_execution_end message_start message_end channel_data turn_end turn_start message_start message_update×10 message_end channel_data turn_end agent_end channel_data extension_ui_request | agent_start turn_start message_start message_end message_start message_update×3 message_end tool_execution_start tool_execution_update×2 tool_execution_end message_start message_end turn_end turn_start message_start message_update×10 message_end turn_end agent_end agent_settled |
| follow_up_while_streaming | custom_entry extension_ui_request custom_entry channel_data×2 agent_start turn_start message_start message_end message_start message_update×2 queue_update message_update×60 message_end channel_data turn_end turn_start queue_update message_start message_end message_start message_update×6 message_end channel_data turn_end agent_end channel_data extension_ui_request | agent_start turn_start message_start message_end message_start message_update×2 queue_update message_update×60 message_end turn_end turn_start queue_update message_start message_end message_start message_update×6 message_end turn_end agent_end agent_settled |
| steer_while_streaming | custom_entry extension_ui_request custom_entry channel_data×2 agent_start turn_start message_start message_end message_start message_update×2 queue_update message_update×60 message_end channel_data turn_end turn_start queue_update message_start message_end message_start message_update×6 message_end channel_data turn_end agent_end channel_data extension_ui_request | agent_start turn_start message_start message_end message_start message_update×2 queue_update message_update×60 message_end turn_end turn_start queue_update message_start message_end message_start message_update×6 message_end turn_end agent_end agent_settled |
| abort_while_streaming | custom_entry extension_ui_request custom_entry channel_data×2 agent_start turn_start message_start message_end message_start message_update×4 message_end channel_data turn_end agent_end channel_data extension_ui_request | agent_start turn_start message_start message_end message_start message_update×3 message_end turn_end agent_end agent_settled |
| session_switching | channel_data extension_ui_request channel_data extension_ui_request channel_data extension_ui_request channel_data extension_ui_request channel_data×2 extension_ui_request channel_data extension_ui_request channel_data extension_ui_request channel_data extension_ui_request channel_data×2 extension_ui_request channel_data extension_ui_request×2 channel_data×2 extension_ui_request channel_data extension_ui_request channel_data extension_ui_request×2 channel_data×2 extension_ui_request channel_data extension_ui_request×2 channel_data×3 custom_entry channel_data | - |
| channels | channel_data×2 custom_entry channel_data×3 custom_entry channel_data×2 extension_ui_request | - |
| direct_bash | - | bash_execution_update |

