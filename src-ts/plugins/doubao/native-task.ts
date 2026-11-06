// shortcut: 依赖桌面端原生模块导出，豆包升级接口后需重新校验；接口缺失时拒绝发送。
export const nativeTaskScript = String.raw`(body, readTexts, readArtifacts, getRequestUrl) => {
  const waiting = window.__mab_doubao_question;
  if (waiting && !window.__mab_doubao_controller?.signal.aborted) {
    window.__mab_doubao_result = null;
    window.__mab_doubao_request_id = body.option.unique_key;
    waiting.resume(body).catch(error => {
      window.__mab_doubao_result = JSON.stringify({ failed: true, requestId: body.option.unique_key, reason: error?.message || String(error) });
    });
    return;
  }
  window.__mab_doubao_controller?.abort();
  const controller = new AbortController();
  window.__mab_doubao_controller = controller;
  window.__mab_doubao_read_artifacts = undefined;
  window.__mab_doubao_request_id = body.option.unique_key;
  let progressSequence = 0;
  let activeRequestId = body.option.unique_key;
  window.__mab_doubao_progress = { requestId: body.option.unique_key, sequence: progressSequence };
  window.__mab_doubao_result = null;
  const finish = result => {
    if (window.__mab_doubao_controller !== controller) return;
    if (!result.waitingForInput && window.__mab_doubao_question?.controller === controller) window.__mab_doubao_question = undefined;
    window.__mab_doubao_result = JSON.stringify({ ...result, requestId: activeRequestId });
  };
  (async () => {
    window.__mab_doubao_request_url = getRequestUrl().href;
    const chunks = window['@flow-web/desktop:stable'];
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
    const named = name => namedModule(name)[name];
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
    controller.signal.addEventListener('abort', () => { Promise.resolve().then(() => handle.cancel()).catch(() => {}); }, { once: true });
    const localIds = new Set(body.messages.map(item => item.local_message_id)), replies = new Map();
    const questionIds = new Set(), messageIds = new Set();
    const submittedQuestions = new Set();
    let expectVideo = false, conversationId = body.client_meta.conversation_id;
    const ask = block => {
      const question = block.content?.interaction_ask_block;
      if (question?.status !== 1 || question.quick_reply_scene || !question.clarify_id || !Array.isArray(question.questions) || !question.questions.length || submittedQuestions.has(question.clarify_id)) return;
      if (window.__mab_doubao_question?.id === question.clarify_id) return;
      let index = 0, unknownSubmission = false;
      const answers = new Map();
      const show = () => {
        const current = question.questions[index];
        const options = (current.options || []).map((option, i) => (i + 1) + '. ' + option.label + (option.description ? '：' + option.description : ''));
        finish({ ok: true, waitingForInput: true, conversationId, reply: [current.title, ...options].filter(Boolean).join('\n') });
      };
      const pending = { id: question.clarify_id, controller, async resume(next) {
        if (next.client_meta.conversation_id !== conversationId) throw Error('豆包原任务正在等待另一会话的用户回答，未取消或发送新任务');
        if (unknownSubmission) throw Error('豆包上次回答的提交状态未知，请在原桌面确认，未重复提交');
        activeRequestId = next.option.unique_key;
        if (next.messages.some(message => message.content_block.some(block => block.block_type !== 10000))) throw Error('请先用文字回答当前问题，附件未提交');
        const text = readTexts(next.messages.map(message => message.content_block)).join('\n').trim();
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
        // 与桌面一致：本地交互收据确认后同步服务端，不把同步失败当成可重发的回答。
        Promise.resolve().then(() => named('officeToolLocalhubFacadeApiService').AGWUploadAskHumanResult({ ask_human_result: { tool_call_id: question.clarify_id, InteractionAsk: { interaction_ask_block_json: JSON.stringify(result) } } })).catch(() => {});
      } };
      window.__mab_doubao_question = pending;
      show();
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
      for (const block of message.content_blocks_v2 || message.content_blocks || message.content_block || []) ask(block);
    };
    for await (const message of handle.subscribe()) {
      if (window.__mab_doubao_controller === controller) window.__mab_doubao_progress = { requestId: activeRequestId, sequence: ++progressSequence };
      if (message.conversation_id) conversationId = message.conversation_id;
      if (localIds.has(message.local_message_id) || localIds.has(message.unique_id)) {
        if (message.error_details?.has_error) throw Error('豆包本地电脑任务发送失败');
        if (message.message_id) questionIds.add(message.message_id);
        continue;
      }
      if (message.reply_id) questionIds.add(message.reply_id);
      collect(message);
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
    const reply = readTexts([...replies.values()].map(blocks => blocks.filter(block => !block.parent_id && block.control_info?.is_visible !== false))).join('\n').trim();
    if (!reply && !media.artifacts.length && !media.pending) throw Error('豆包本地电脑任务未返回结果');
    finish({ ok: true, reply, conversationId, ...media, requestId: body.option.unique_key, questionIds: [...questionIds], messageIds: [...messageIds] });
  })().catch(error => { finish({ failed: true, requestId: body.option.unique_key, reason: error?.message || String(error) }); });
}`;
