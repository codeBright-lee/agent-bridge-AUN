// shortcut: 依赖桌面端原生模块导出，豆包升级接口后需重新校验；接口缺失时拒绝发送。
export const nativeTaskScript = String.raw`(body, readTexts, readArtifacts, getRequestUrl) => {
  const response = body.bridge_interaction?.response;
  const failedResult = (requestId, error) => {
    const reason = error?.message || String(error);
    const errorCode = /^DOUBAO_INTERACTION_[A-Z0-9_]+/.exec(reason)?.[0];
    return { failed: true, requestId, reason, ...(errorCode ? { errorCode } : {}) };
  };
  const failInteraction = error => {
    const result = failedResult(body.option.unique_key, error);
    result.errorCode ||= 'DOUBAO_INTERACTION_INVALID';
    window.__mab_doubao_result = JSON.stringify(result);
  };
  const waiting = window.__mab_doubao_question;
  if (waiting && !window.__mab_doubao_controller?.signal.aborted) {
    const snapshot = waiting.snapshot;
    if (waiting.taskBound || response) {
      if (!response) { failInteraction('豆包原任务正在等待结构化授权，普通正文不能代替确认'); return; }
      if (!snapshot || response.sessionId !== snapshot.sessionId || body.client_meta.conversation_id !== snapshot.sessionId || response.interactionId !== snapshot.interactionId || response.revision !== snapshot.revision) { failInteraction('豆包授权凭证已失效或与原会话不一致，未确认'); return; }
      const index = snapshot.options.findIndex(option => option.optionId === response.optionId);
      if (index < 0) { failInteraction('豆包原生授权选项不存在，未确认'); return; }
      // 提交前消费快照；回执未知时不能再次执行授权动作。
      waiting.snapshot = undefined;
      body.bridge_interaction.answer = String(index + 1);
    }
    window.__mab_doubao_result = null;
    window.__mab_doubao_request_id = body.option.unique_key;
    waiting.resume(body).catch(failInteraction);
    return;
  }
  if (response) { failInteraction('豆包授权已处理或原任务不存在，未发送新任务'); return; }
  window.__mab_doubao_controller?.abort();
  const controller = new AbortController();
  window.__mab_doubao_controller = controller;
  window.__mab_doubao_read_artifacts = undefined;
  window.__mab_doubao_request_id = body.option.unique_key;
  let progressSequence = 0;
  let activeRequestId = body.option.unique_key;
  const taskBound = body.bridge_interaction?.mode === 'task-bound';
  let interactionRevision = 0;
  let interrupted = false, deferredResult;
  window.__mab_doubao_progress = { requestId: body.option.unique_key, sequence: progressSequence };
  window.__mab_doubao_result = null;
  const finish = result => {
    if (window.__mab_doubao_controller !== controller) return;
    if (interrupted && !result.interrupted) { deferredResult = result; return; }
    if (!result.waitingForInput && window.__mab_doubao_question?.controller === controller) window.__mab_doubao_question = undefined;
    window.__mab_doubao_result = JSON.stringify({ ...result, requestId: activeRequestId });
  };
  (async () => {
    window.__mab_doubao_request_url = getRequestUrl().href;
    // 豆包 2.32 将本地 webpack runtime 改名，兼容新版并保留旧版入口。
    const chunks = window['@flow-web/desktop:stable'] || window['chunk_@flow-web/desktop'];
    if (!Array.isArray(chunks)) throw Error('豆包本地电脑原生接口不可用，请检查桌面端版本');
    let requireNative;
    chunks.push([['mab_task_' + body.option.unique_key], {}, value => { requireNative = value; }]);
    const factories = () => new Map([...chunks.flatMap(chunk => Object.entries(chunk[1] || {})), ...Object.entries(requireNative?.m || {})]);
    const load = (marker, extra = '') => {
      for (const [id, factory] of factories()) if (String(factory).includes(marker) && String(factory).includes(extra)) return requireNative(id);
      throw Error('豆包本地电脑接口缺失：' + marker);
    };
    const namedModule = name => {
      const declaration = new RegExp('(?:^|[,{;])\\s*(?:[\\w$]+\\.)*(?:"' + name + '"|\\x27' + name + '\\x27|' + name + ')\\s*(?::|=(?!=)|\\([^)]*\\)\\s*\\{|(?=[,}]))');
      for (const [id, factory] of factories()) {
        if (!declaration.test(String(factory))) continue;
        const module = requireNative(id);
        if (module?.[name] !== undefined) return module;
      }
      throw Error('豆包本地电脑接口缺失：' + name);
    };
    const named = name => {
      try { return namedModule(name)[name]; }
      catch (error) {
        if (name !== 'AgentMode' && name !== 'officeToolLocalhubFacadeApiService') throw error;
        // 新版缩短导出名，只接受原生枚举或已初始化的唯一服务实例。
        const matches = new Set(), enumKeys = ['Unknown', 'MOA', 'Chat'];
        for (const [id, factory] of factories()) {
          const source = String(factory);
          if (name === 'AgentMode' ? !/\.MOA\s*=/.test(source) || !/\.Chat\s*=/.test(source) : !/\binitApiService\s*\)?\s*\(\s*["']officeToolLocalhubFacade["']\s*,/.test(source)) continue;
          for (const candidate of Object.values(requireNative(id) || {})) {
            if (!candidate || typeof candidate !== 'object') continue;
            if (name === 'AgentMode') {
              const values = enumKeys.map(key => candidate[key]);
              if (Object.keys(candidate).length === 6 && values.every(Number.isSafeInteger) && new Set(values).size === 3 && enumKeys.every(key => candidate[candidate[key]] === key)) matches.add(candidate);
            } else if (['AGWUploadAskHumanResult', 'AGWUploadAskHumanWarnResult', 'AGWUploadToolCallResult'].every(method => typeof candidate[method] === 'function')) matches.add(candidate);
          }
        }
        if (name === 'AgentMode' && matches.size) {
          const [mode] = matches;
          if ([...matches].some(candidate => enumKeys.some(key => candidate[key] !== mode[key]))) throw Error('豆包本地电脑接口冲突：AgentMode 候选值冲突');
          return mode;
        }
        if (matches.size === 1) return [...matches][0];
        throw error;
      }
    };
    const only = (module, predicate) => {
      const matches = Object.values(module).filter(value => typeof value === 'function' && predicate(value));
      if (matches.length !== 1) throw Error('豆包本地电脑原生接口不兼容');
      return matches[0];
    };
    const environment = await named('sandboxEnvironmentController').query();
    if (!environment.isReady || !environment.environmentId) throw Error('豆包本地电脑环境未就绪，请在当前桌面登录态中检查本地电脑功能');
    const getStore = only(load('chat-ioc-manager: cannot bind empty store'), value => String(value).includes('it is async store'));
    const state = getStore('chatInputStore').getState();
    const agentMode = named('AgentMode').MOA;
    const mode = state.modeSelectConfigs?.menu_item_list?.find(item => Number(item.agent_mode) === agentMode);
    if (!mode) throw Error('当前豆包登录态未提供任务模式，不能使用本地电脑');
    const modeId = state.modeSelectConfigsV2?.mode_list?.item_list?.find(item => Number(item.agent_mode) === agentMode)?.mode_id || mode.default_mode;
    if (!modeId) throw Error('豆包本地电脑任务模式标识缺失');
    const getAuthorization = only(load('new WeakMap', 'sandboxAuthType:'), value => value.length === 0);
    const authorization = getAuthorization();
    if (!authorization || typeof authorization.sandboxAuthType !== 'number') throw Error('无法读取豆包本地电脑授权设置');
    const getService = only(load('chat-ioc-manager: cannot bind empty service'), value => value.constructor.name === 'AsyncFunction');
    const service = await getService('chatIMService');
    const messageService = await service?.getMessageService();
    if (!messageService?.sendMessage) throw Error('豆包本地电脑消息服务未就绪');
    const scope = body.client_meta.conversation_id || body.client_meta.local_conversation_id;
    const taskApi = namedModule('buildGeneralAgentCompletionTaskParam');
    const clientOption = await taskApi.buildGeneralAgentCompletionTaskParam(scope);
    if (!clientOption.sandbox_id || !clientOption.workspace) throw Error('豆包本地电脑工作区或运行环境不可用');
    const workspace = clientOption.workspace;
    const runtimeType = taskApi.GeneralAgentRuntimeType.LocalPC;
    const modify = only(load('general_agent_conversation_modify_params'), value => value.constructor.name === 'AsyncFunction');
    const changes = await modify({ completionTaskParam: clientOption, messageConversationId: scope, primaryWorkspace: clientOption.workspace, runtimeType, sandboxAuthType: authorization.sandboxAuthType });
    const general = { ...changes, runtime_type: runtimeType, server_do_compare: true, client_option: {
      ...clientOption, sandbox_id: undefined, sandbox_env_id: clientOption.sandbox_id,
      shared_folder_path: [clientOption.workspace], sandbox_auth_type: authorization.sandboxAuthType,
    } };
    const connector = await named('getFeishuConnectorEnabledForConversation')(scope);
    const connectorInfo = only(load('connector_info_list', 'wrapped:!0'), value => {
      const source = String(value); return source.includes('connector_id:') && source.includes('switch:') && source.includes('connector_vendor:');
    });
    const extra = {
      agent_mode: String(agentMode), use_deep_think: String(mode.menu_type ?? mode.item_id), mode_id: String(modeId),
      model_item_key: mode.model_item_key, model_extra_params: JSON.stringify(mode.model_extra_params || {}),
      reasoning_effort: String(mode.reasoning_effort_config?.default_level ?? body.option.model_config.reasoning_effort),
      general_task_param: JSON.stringify(general), mention_plugin_list: body.option.aggregate_params.mention_plugin_list,
      ...(connector ? { connector_info_list: JSON.stringify([connectorInfo(connector.enabled, connector.id)]) } : {}),
      ...(!body.client_meta.conversation_id ? {
        conversation_init_option: JSON.stringify({ need_ack_conversation: true }),
        conversation_init_ext: JSON.stringify({ mode_id: String(modeId), agent_task_param: JSON.stringify(changes.agent_task_param) }),
      } : {}),
    };
    let create;
    try { create = named('createSendMessage'); }
    catch (error) {
      // 豆包生产构建会缩短导出名，按用户消息对象结构确认纯构造函数。
      const context = { conversation_id: 'mab-probe', local_conversation_id: 'mab-probe-local', bot_id: 'mab-probe-bot', conversation_type: 0, last_section_id: '' };
      const blocks = [];
      const message = { unique_id: 'mab-probe', content_blocks_v2: blocks, ext: {} };
      const matches = [];
      for (const [id, factory] of factories()) {
        const source = String(factory);
        if (!source.includes('local_message_id') || !source.includes('content_blocks_v2') || !source.includes('user_type') || !source.includes('create_from')) continue;
        for (const candidate of Object.values(requireNative(id) || {})) {
          if (typeof candidate !== 'function') continue;
          try {
            const result = candidate({ conversationContext: context, message });
            if (result?.local_message_id === message.unique_id && result?.unique_id === message.unique_id && result?.content_blocks_v2 === blocks && result?.conversation_id === context.conversation_id && result?.bot_id === context.bot_id && result?.user_type !== undefined) matches.push(candidate);
          } catch { /* 其它导出不是消息构造函数 */ }
        }
      }
      if (matches.length !== 1) throw error;
      create = matches[0];
    }
    if (typeof create !== 'function') throw Error('豆包本地电脑发送接口不兼容：createSendMessage');
    const messages = body.messages.map(item => create({ conversationContext: {
      conversation_id: body.client_meta.conversation_id || undefined,
      local_conversation_id: body.client_meta.conversation_id ? undefined : scope, bot_id: body.client_meta.bot_id,
    }, message: { content_blocks_v2: item.content_block, unique_id: item.local_message_id, ext: extra } }));
    controller.signal.throwIfAborted();
    const handle = messageService.sendMessage({ messages, sessionId: body.option.unique_key, session: { reportParams: { is_local_computer_on: 1 } }, sendMode: 'normal' });
    const cancel = () => { Promise.resolve().then(() => handle.cancel()).catch(() => {}); };
    controller.signal.addEventListener('abort', cancel, { once: true });
    const localIds = new Set(body.messages.map(item => item.local_message_id)), replies = new Map();
    const questionIds = new Set(), messageIds = new Set();
    const submittedQuestions = new Set();
    let expectVideo = false, conversationId = body.client_meta.conversation_id, replyPrefix = '', displayedConversationId;
    const holdQuestion = pending => {
      pending.taskBound = taskBound;
      pending.answered = new Promise(resolve => {
        pending.release = () => { controller.signal.removeEventListener('abort', pending.release); resolve(); };
        controller.signal.addEventListener('abort', pending.release, { once: true });
      });
      window.__mab_doubao_question = pending;
    };
    const showQuestion = (pending, prompt, labels) => {
      if (!labels.length || labels.length > 32 || labels.some(label => typeof label !== 'string' || !label || label.length > 1000) || typeof prompt !== 'string' || !prompt || prompt.length > 6000) {
        return;
      }
      const revision = body.option.unique_key + ':' + (++interactionRevision);
      pending.snapshot = { interactionId: revision, revision, sessionId: conversationId, prompt, options: labels.map((label, index) => ({ optionId: revision + ':' + index, label })) };
      return pending.snapshot;
    };
    const answerText = next => {
      if (next.client_meta.conversation_id !== conversationId) throw Error('豆包原任务正在等待另一会话的用户回答，未取消或发送新任务');
      activeRequestId = next.option.unique_key;
      replyPrefix = visibleReply(true);
      if (next.messages.some(message => message.content_block.some(block => block.block_type !== 10000))) throw Error('请先用文字回答当前问题，附件未提交');
      return next.bridge_interaction?.answer || readTexts(next.messages.map(message => message.content_block)).join('\n').trim();
    };
    const ask = block => {
      const question = block.content?.interaction_ask_block;
      if (question?.status !== 1 || question.quick_reply_scene || !question.clarify_id || !Array.isArray(question.questions) || !question.questions.length || submittedQuestions.has(question.clarify_id)) return;
      if (window.__mab_doubao_question?.controller === controller) return;
      let index = 0, unknownSubmission = false;
      const answers = new Map();
      const show = () => {
        const current = question.questions[index];
        const options = (current.options || []).map((option, i) => (i + 1) + '. ' + option.label + (option.description ? '：' + option.description : ''));
        const questionText = [current.title, ...options, taskBound ? '请使用当前 AUN 授权卡片选择，原任务正在等待你的决定。' : '请在当前 AUN 对话回复选项编号或答案，原任务正在等待你的选择。'].filter(Boolean).join('\n');
        const interaction = showQuestion(pending, current.title, (current.options || []).map(option => option.label + (option.description ? '：' + option.description : '')));
        finish({ ok: true, waitingForInput: true, interactionId: question.clarify_id, conversationId, interaction, reply: [visibleReply(), questionText].filter(Boolean).join('\n\n') });
      };
      const pending = { id: question.clarify_id, controller, async resume(next) {
        const text = answerText(next);
        if (unknownSubmission) throw Error('豆包上次回答的提交状态未知，请在原桌面确认，未重复提交');
        const current = question.questions[index], options = current.options || [];
        const selected = options.find(option => option.label === text) || (/^[1-9]\d*$/.test(text) ? options[Number(text) - 1] : undefined);
        let answer;
        if (selected && (!selected.action_type || selected.action_type === 0)) answer = { status: 2, selected_option_ids: [selected.option_id], question_id: current.question_id };
        else if (text && (current.type === 3 || current.question_capability?.allow_text === true)) answer = { status: 2, selected_option_ids: [], capability_answer: { text }, question_id: current.question_id };
        if (!answer) { show(); return; }
        answers.set(current.question_id, answer);
        if (index + 1 < question.questions.length) { index++; show(); return; }
        const result = { ...question, status: 2, questions: question.questions.map(item => ({ ...item, answer: answers.get(item.question_id) })) };
        const submit = only(load('Interaction submit receipt timed out'), value => value.constructor.name === 'AsyncFunction');
        unknownSubmission = true;
        const receipt = await submit({ interactionId: question.clarify_id, payload: { kind: 'interaction-ask-block', cancelled: false, interactionAskBlockJson: JSON.stringify(result) } });
        if (!receipt?.accepted) { unknownSubmission = false; throw Error('豆包未接受本次回答，原任务仍在等待'); }
        submittedQuestions.add(question.clarify_id);
        if (window.__mab_doubao_question === pending) window.__mab_doubao_question = undefined;
        pending.release();
        // 与桌面一致：本地交互收据确认后同步服务端，不把同步失败当成可重发的回答。
        Promise.resolve().then(() => named('officeToolLocalhubFacadeApiService').AGWUploadAskHumanResult({ ask_human_result: { tool_call_id: question.clarify_id, InteractionAsk: { interaction_ask_block_json: JSON.stringify(result) } } })).catch(() => {});
      } };
      holdQuestion(pending);
      show();
    };
    const askQuickReply = (block, message) => {
      const quick = block.content?.quick_reply_block ?? block.content?.quickReplyBlock;
      if (!quick || ![2, 6, 7, 8, 9, 10, 12].includes(Number(quick.scene)) || Number(quick.status) === 2 || !quick.items?.length || !block.block_id || submittedQuestions.has(block.block_id) || window.__mab_doubao_question?.controller === controller) return;
      const context = quick.decision_context ?? quick.decisionContext;
      const items = quick.items.map(item => ({ ...item, action_type: Number(item.action_type ?? item.actionType), schema_payload: item.schema_payload ?? item.schemaPayload, extra_params: item.extra_params ?? item.extraParams }));
      const operation = items.some(item => item.action_type === 1015);
      const windowsAuthorization = items.some(item => [1015, 1023, 1024].includes(item.action_type));
      const nativeAction = item => {
        const matches = new Map();
        if (windowsAuthorization) {
          let parsed;
          try { parsed = JSON.parse(item.schema_payload); } catch {}
          if (!parsed?.tool_call_id || !parsed?.client_option?.params?.authorization_id) throw Error('DOUBAO_INTERACTION_NATIVE_ACTION_UNAVAILABLE：豆包授权缺少原任务凭证，未提交，原任务仍在等待');
        }
        for (const button of document.querySelectorAll('button')) {
          const label = String(button.innerText || '').trim().replace(/\s+esc$/i, '').replace(/\s+/g, ' ');
          if (label && label !== item.text.trim().replace(/\s+/g, ' ')) continue;
          const key = Object.keys(button).find(name => name.startsWith('__reactFiber$'));
          let match;
          for (let fiber = key && button[key]; fiber; fiber = fiber.return) {
            const props = fiber.memoizedProps;
            if (!Array.isArray(props?.items) || typeof props.onAction !== 'function' || typeof props.onResolved !== 'function') continue;
            if (item.action_type === 1015 && typeof props.onBeginOperation !== 'function') continue;
            let owner = fiber, portalOwner;
            while (owner) {
              if (owner.memoizedProps?.block?.block_id || owner.memoizedProps?.block_id) break;
              if (owner.memoizedProps?.snapshot?.target?.chatId) portalOwner = owner;
              owner = owner.return;
            }
            const blockId = owner?.memoizedProps?.block?.block_id ?? owner?.memoizedProps?.block_id;
            const portal = windowsAuthorization && !blockId && portalOwner?.memoizedProps?.snapshot?.target?.chatId === conversationId;
            if ((blockId !== block.block_id && !portal) || props.items.length !== items.length) continue;
            const sourceMessage = (owner || portalOwner)?.memoizedProps?.message;
            if (sourceMessage && (sourceMessage.message_id !== message.message_id || (sourceMessage.conversation_id || sourceMessage.local_conversation_id) !== conversationId)) continue;
            const matchesBlockItems = props.items.every((candidate, index) => {
              const source = items[index];
              return candidate?.text === source.text && Number(candidate.action_type ?? candidate.actionType) === source.action_type
                && (candidate.schema_payload ?? candidate.schemaPayload) === source.schema_payload;
            });
            if (!matchesBlockItems) continue;
            const selected = props.items.find(candidate => candidate?.text === item.text
              && Number(candidate.action_type ?? candidate.actionType) === item.action_type
              && (candidate.schema_payload ?? candidate.schemaPayload) === item.schema_payload);
            // 按钮包装器会吞掉回执，使用上层完整动作及卡片收起回调。
            if (selected) match = { onAction: props.onAction, onBeginOperation: props.onBeginOperation, onResolved: props.onResolved, item: selected };
          }
          if (match) matches.set(match.onAction, match);
        }
        if (matches.size !== 1) throw Error('DOUBAO_INTERACTION_NATIVE_ACTION_UNAVAILABLE：未能唯一定位豆包原生授权界面动作，未提交，原任务仍在等待');
        return [...matches.values()][0];
      };
      let unknownSubmission = false, operationItem, choices = items;
      const optionText = (item, index) => item === operationItem ? '已操作完成' : item.text || '选项 ' + (index + 1);
      const show = () => {
        const prompt = [context?.title, context?.content, quick.guide_text ?? quick.guideText].filter(Boolean).join('\n');
        const labels = choices.map(optionText);
        const interaction = showQuestion(pending, prompt, labels);
        finish({ ok: true, waitingForInput: true, interactionId: block.block_id, conversationId, interaction, reply: [visibleReply(), [
        prompt,
        ...labels.map((label, i) => (i + 1) + '. ' + label),
        taskBound ? '请使用当前 AUN 授权卡片选择，原任务正在等待你的决定。' : '请在当前 AUN 对话回复选项编号或原文，原任务正在等待你的选择。',
      ].filter(Boolean).join('\n')].filter(Boolean).join('\n\n') });
      };
      const pending = { id: block.block_id, controller, async resume(next) {
        const text = answerText(next);
        if (unknownSubmission) throw Error('DOUBAO_INTERACTION_RESULT_UNKNOWN：上次选项提交状态未知，保留原任务，未重复执行');
        const index = /^[1-9]\d*$/.test(text) ? Number(text) - 1 : choices.findIndex((item, i) => optionText(item, i) === text);
        const item = choices[index];
        if (!item) { show(); return; }
        const native = ([1015, 1016, 1023, 1024].includes(item.action_type) || operation && item.action_type === 1009) ? nativeAction(item) : undefined;
        if (item.action_type === 1015 && !operationItem) {
          if (typeof native?.onBeginOperation !== 'function') throw Error('DOUBAO_INTERACTION_NATIVE_ACTION_UNAVAILABLE：豆包接管窗口操作不可用，未提交，原任务仍在等待');
          unknownSubmission = true;
          try {
            if (await native.onBeginOperation(native.item) !== true) { unknownSubmission = false; throw Error('DOUBAO_INTERACTION_REJECTED：豆包未能打开接管操作窗口，原任务仍在等待'); }
            operationItem = native.item;
            choices = [operationItem, ...items.filter(candidate => candidate.action_type !== 1015)];
            unknownSubmission = false;
            show();
            return;
          } catch (error) {
            if (!unknownSubmission) throw error;
            throw Error('DOUBAO_INTERACTION_SUBMIT_UNKNOWN：豆包接管窗口启动状态未知，未重复执行：' + (error?.message || String(error)));
          }
        }
        const actions = native ? undefined : Object.values(load('cua_file_permission_elevation_action_submit_failed')).find(value => Array.isArray(value) && value.every(action => typeof action.type === 'number'));
        const action = actions?.find(action => action.type === item.action_type);
        if (!native && typeof action?.execute !== 'function') throw Error('DOUBAO_INTERACTION_DESKTOP_REQUIRED：选项“' + item.text + '”需要在豆包桌面完成文件选择或授权（动作 ' + item.action_type + '），原任务已保留，未自动选择');
        const raw = item.schema_payload;
        let parsed;
        try { parsed = typeof raw === 'string' ? JSON.parse(raw) : raw; }
        catch { throw Error('DOUBAO_INTERACTION_INVALID：豆包选项参数格式无效，未执行，原任务仍在等待'); }
        let rejected = false;
        unknownSubmission = true;
        let result;
        try {
          result = native ? await native.onAction(native.item) : await action.execute({ item, itemIndex: index, block, message, conversationId, messageId: message.message_id, extraParams: item.extra_params, schemaPayload: { raw, parsed }, onLocalSubmitRejected: () => { rejected = true; } });
          if (native && !(operation && result === true) && (result?.handled !== true || result?.settleCard !== true)) throw Error('豆包原生初始化动作未返回完成回执');
          if (native) native.onResolved();
        }
        catch (error) { throw Error('DOUBAO_INTERACTION_SUBMIT_UNKNOWN：向豆包提交选项“' + item.text + '”失败（交互 ' + block.block_id + '，动作 ' + item.action_type + '），提交状态未知，未重复执行：' + (error?.message || String(error))); }
        if (rejected || result === false || result?.accepted === false) { unknownSubmission = false; throw Error('DOUBAO_INTERACTION_REJECTED：豆包未接受本次选择，原任务仍在等待'); }
        submittedQuestions.add(block.block_id);
        if (window.__mab_doubao_question === pending) window.__mab_doubao_question = undefined;
        pending.release();
      } };
      holdQuestion(pending);
      show();
    };
    const visibleReply = (full = false) => {
      const reply = readTexts([...replies.values()].flatMap(blocks => blocks.filter(block => !block.parent_id && block.control_info?.is_visible !== false && (block.block_type === undefined || block.block_type === 10000)).map(block => ({ text_block: block.content?.text_block ?? block.text_block })))).join('\n').trim();
      return !full && reply.startsWith(replyPrefix) ? reply.slice(replyPrefix.length).trimStart() : reply;
    };
    const collect = message => {
      const statuses = Object.values(message.final_status || {});
      if (statuses.some(status => ['Broken', 'CancelError', 'Cancelled', 'Canceled'].includes(status))) throw Error('豆包本地电脑任务已中止');
      if (message.error_details?.has_error || statuses.some(status => ['Error', 'PanicError', 'ExpectError'].includes(status))) throw Error(message.error_details?.error_msg || '豆包本地电脑任务执行失败');
      if (message.ext?.has_video_gen === '1' || message.ext?.has_video_gen === 1) expectVideo = true;
      if (message.message_id) {
        messageIds.add(message.message_id);
        replies.set(message.message_id, message.content_blocks_v2 || message.content_blocks || message.content_block || []);
      }
      for (const block of message.content_blocks_v2 || message.content_blocks || message.content_block || []) { ask(block); askQuickReply(block, message); }
    };
    window.__mab_doubao_interrupt = async requestId => {
      if (window.__mab_doubao_controller !== controller || requestId !== activeRequestId) throw Error('豆包原请求已变化，未中断其他任务');
      if (!conversationId || window.__mab_doubao_question?.controller === controller) throw Error('豆包尚未确认原生会话或正在等待授权，未中断');
      if (window.__mab_doubao_result !== null) return { sessionId: conversationId, interrupted: false };
      if (interrupted) throw Error('豆包原请求正在中断，请查询原请求');
      interrupted = true;
      try { await handle.cancel(); }
      catch (error) { interrupted = false; if (deferredResult) finish(deferredResult); throw error; }
      const reply = visibleReply();
      finish({ ok: true, interrupted: true, conversationId, reply: reply + (reply ? '\n\n' : '') + '本轮生成已中断，可在原会话继续补充。' });
      controller.signal.removeEventListener('abort', cancel);
      controller.abort();
      return { sessionId: conversationId, interrupted: true };
    };
    for await (const message of handle.subscribe()) {
      if (controller.signal.aborted) break;
      if (window.__mab_doubao_controller === controller) window.__mab_doubao_progress = { requestId: activeRequestId, sequence: ++progressSequence };
      if (message.conversation_id) {
        conversationId = message.conversation_id;
        if (!displayedConversationId) {
          const navigation = await getService('chatNavigateService');
          controller.signal.throwIfAborted();
          if (typeof navigation?.navigateToChatDetailPage !== 'function') throw Error('豆包原生会话展示接口不可用，无法接收授权动作');
          // 后台发送不会自动跳转，授权浮层只能在对应原生会话渲染。
          navigation.navigateToChatDetailPage({ conversationId });
          displayedConversationId = conversationId;
        }
      }
      if (localIds.has(message.local_message_id) || localIds.has(message.unique_id)) {
        if (message.error_details?.has_error) throw Error('豆包本地电脑任务发送失败');
        if (message.message_id) questionIds.add(message.message_id);
        continue;
      }
      if (message.reply_id) questionIds.add(message.reply_id);
      collect(message);
      if (window.__mab_doubao_controller === controller) window.__mab_doubao_progress = { requestId: activeRequestId, sequence: progressSequence, reply: visibleReply() };
      // 交互先回传；收到回答前保留订阅，避免尾部消息覆盖题目或抢先结束任务。
      const pending = window.__mab_doubao_question;
      if (pending?.controller === controller) { await pending.answered; controller.signal.throwIfAborted(); }
    }
    const mediaSnapshot = () => {
      const media = readArtifacts([...replies.values()], workspace);
      return { ...media, pending: media.pending || (expectVideo && !media.artifacts.some(item => item.kind === 'video')) };
    };
    // 异步媒体按本轮引用读取原生消息列表，不依赖人工当前打开的会话。
    if (window.__mab_doubao_controller !== controller) throw Error('豆包本地电脑原任务上下文已变化');
    window.__mab_doubao_read_artifacts = async requestId => {
      if (requestId !== activeRequestId || window.__mab_doubao_controller !== controller) throw Error('豆包本地电脑原任务上下文已变化');
      controller.signal.throwIfAborted();
      if (typeof messageService.fetchAndUpdateMessageList !== 'function') throw Error('豆包本地电脑异步产物读取接口不可用');
      const page = await messageService.fetchAndUpdateMessageList({ conversationId, options: { limit: 50 } });
      for (const message of page?.messages || []) {
        if (message.conversation_id !== conversationId) continue;
        const reference = message.ext?.reference_info;
        const match = typeof reference === 'string' ? reference.match(/"referenced_message_id"\s*:\s*(?:"([^"\n]+)"|(\d+))/) : null;
        const referenceId = match?.[1] || match?.[2];
        if (messageIds.has(message.message_id) || questionIds.has(message.reply_id) || questionIds.has(referenceId)) collect(message);
      }
      return mediaSnapshot();
    };
    const media = mediaSnapshot();
    const reply = visibleReply();
    if (!reply && !media.artifacts.length && !media.pending) throw Error('豆包本地电脑任务未返回结果');
    finish({ ok: true, reply, conversationId, ...media, requestId: body.option.unique_key, questionIds: [...questionIds], messageIds: [...messageIds] });
  })().catch(error => { finish(failedResult(body.option.unique_key, error)); });
}`;
