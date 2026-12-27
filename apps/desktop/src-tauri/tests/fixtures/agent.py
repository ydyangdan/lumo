acp_session_id='acp1'
#!/usr/bin/env python3
"""Deterministic protocol peer for exercising real pipes, permissions and shutdown."""
import sys, json, time, os
# JSON-RPC pipes are UTF-8 on every platform, independent of the Windows
# console code page. This is a QA peer, never shipped in the application.
for stream in (sys.stdin, sys.stdout, sys.stderr):
    stream.reconfigure(encoding='utf-8')
if sys.argv[1:] == ['cursor-auth', 'models']:
    assert os.environ.get('NO_OPEN_BROWSER') == '1'
    print('Not logged in', file=sys.stderr)
    sys.exit(1)
if sys.argv[1:] == ['reasoning-cursor-catalog', 'models']:
    print('auto - Auto (default)\nfixture-second-low - Fixture Second Low\nfixture-second-high - Fixture Second High')
    sys.exit(0)
if sys.argv[1:] == ['reasoning-cursor-fallback', 'models']:
    sys.exit(1)
protocol,mode=sys.argv[1:3]
wait_for_switch = mode == 'permission-switch'
if wait_for_switch:
    mode = 'permission-ask'
assert mode != 'reasoning-cursor-catalog', 'Cursor model discovery should use the CLI catalog'
authenticated=False
antigravity_prompt_count=0
reasoning_model='fixture-model'
reasoning_level='low'
def reasoning_options():
    levels=['low','high'] if reasoning_model=='fixture-model' else ['off','extra.high']
    return [
        {'id':'agent-model','category':'model','type':'select','currentValue':reasoning_model,
         'options':[{'group':'fixture','name':'Fixture','options':[
             {'value':'fixture-model','name':'Fixture Model'},
             {'value':'fixture-second','name':'Fixture Second'}]}]},
        {'id':'thinking','category':'thought_level','type':'select','currentValue':reasoning_level,
         'defaultValue':levels[0],'options':[{'value':level,'name':level} for level in levels]}
    ]
def cursor_reasoning_options():
    model, effort = reasoning_options()
    model['options'][0]['options'].append({'value':'fixture-plain','name':'Fixture Plain'})
    if reasoning_model=='fixture-plain':
        return [model, {'id':'fast','category':'model_config','type':'select',
                        'currentValue':'false','options':[{'value':'false'},{'value':'true'}]}]
    return [model, effort]
if mode=='isolation':
    from pathlib import Path
    variable='CODEX_HOME' if protocol=='codex' else 'CLAUDE_CONFIG_DIR'
    directory=Path(os.environ[variable])
    assert directory.name==protocol and directory.parent.name=='agent-state'
    if protocol=='codex':
        assert os.environ['CODEX_SQLITE_HOME']==str(directory)
        overrides=[sys.argv[i+1] for i,a in enumerate(sys.argv[:-1]) if a=='-c']
        assert 'sqlite_home='+json.dumps(str(directory),ensure_ascii=False) in overrides
        assert 'log_dir='+json.dumps(str(directory/'log'),ensure_ascii=False) in overrides
    (directory/'fixture-session.json').write_text(json.dumps({'prompt':'LUMO_PRIVATE_SESSION'}))
def send(value):print(json.dumps(value),flush=True)
def notify(method,params):send({'jsonrpc':'2.0','method':method,'params':params})
def reply(v,result):send({'jsonrpc':'2.0','id':v['id'],'result':result})
def claude_indexed_snapshots():
    def stream(event_type, **fields):
        send({'type': 'stream_event', 'parent_tool_use_id': None,
              'event': {'type': event_type, **fields}})

    def snapshot(message_id, *blocks):
        send({'type': 'assistant', 'parent_tool_use_id': None,
              'message': {'id': message_id, 'content': blocks}})

    # Claude Code emits one assistant snapshot per completed block, with the
    # same message ID and with no native block index in that snapshot.
    message_id = 'indexed-message'
    stream('message_start', message={'id': message_id})
    stream('content_block_start', index=0, content_block={'type': 'thinking', 'thinking': ''})
    stream('content_block_delta', index=0, delta={'type': 'thinking_delta', 'thinking': 'Plan'})
    snapshot(message_id, {'type': 'thinking', 'thinking': 'Plan'})
    stream('content_block_stop', index=0)

    for index, initial, parts in [(1, '', ['Repeated', ' paragraph.']),
                                  (2, 'Repeated', [' provisional wording.'])]:
        stream('content_block_start', index=index, content_block={'type': 'text', 'text': initial})
        for part in parts:
            stream('content_block_delta', index=index, delta={'type': 'text_delta', 'text': part})
        snapshot(message_id, {'type': 'text', 'text': 'Repeated paragraph.'})
        stream('content_block_stop', index=index)

    tool = {'type': 'tool_use', 'id': 'fixture-tool', 'name': 'Read'}
    stream('content_block_start', index=3, content_block={**tool, 'input': {}})
    snapshot(message_id, {**tool, 'input': {'file_path': 'fixture.txt'}})
    stream('content_block_stop', index=3)
    stream('message_stop')
    send({'type': 'user', 'message': {'content': [
        {'type': 'tool_result', 'tool_use_id': 'fixture-tool', 'content': 'fixture result'}]}})

    stream('message_start', message={'id': 'after-tool'})
    stream('content_block_start', index=0, content_block={'type': 'text', 'text': 'Stream only.'})
    stream('content_block_stop', index=0)
    stream('message_stop')
    snapshot('full-only', {'type': 'text', 'text': 'Snapshot only.'},
             {'type': 'text', 'text': 'Snapshot only.'})
    send({'type': 'result', 'is_error': False, 'result': 'Snapshot only.'})

def output():
    if wait_for_switch:
        # The permission response was checked by the protocol handler below.
        signal = json.loads(next(sys.stdin))
        assert signal == {'fixture': 'permission-switched'}
    text='allowed' if mode!='deny' else 'denied'
    if mode=='title':text='<lumo-title>客户端架构评审</lumo-title>\n\n正常任务回复'
    if protocol=='codex':
        for part in ([text[:5],text[5:17],text[17:]] if mode=='title' else [text]):
            notify('item/agentMessage/delta',{'itemId':'answer','delta':part})
        notify('item/completed',{'item':{'id':'answer','type':'agentMessage','text':text}})
        if mode=='goal': notify('thread/goal/updated',{'goal':{'status':'complete','tokensUsed':123},'threadId':'codex1'})
        if mode=='usage':notify('thread/tokenUsage/updated',{'threadId':'codex1','tokenUsage':{'total':{'inputTokens':100,'outputTokens':20,'totalTokens':120,'cachedInputTokens':80}}})
        notify('turn/completed',{'turn':{'id':'turn1','status':'completed'}})
    elif protocol=='zcode':
        notify('session/event',{'sessionId':'zcode1','type':'model.streaming','payload':{'kind':'text_delta','assistantMessageId':'answer','delta':text}})
        notify('state.updated',{'sessionId':'zcode1','reason':'prompt_completed'})
    elif protocol=='claude':
        send({'type':'stream_event','event':{'type':'message_start','message':{'id':'msg2'}}})
        send({'type':'stream_event','event':{'type':'content_block_delta','index':0,'delta':{'type':'text_delta','text':text}}})
        send({'type':'assistant','message':{'id':'msg2','content':[{'type':'text','text':text}]}})
        send({'type':'result','is_error':False,'result':text,'errors':[],**({'usage':{'input_tokens':10,'output_tokens':5,'cache_read_input_tokens':20},'total_cost_usd':0.02} if mode=='usage' else {})})
    else:
        notify('session/update',{'sessionId':acp_session_id,'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':text}}})
        if mode=='usage':notify('session/update',{'sessionId':acp_session_id,'update':{'sessionUpdate':'usage_update','used':200,'size':1000}})
        send({'jsonrpc':'2.0','id':prompt_id,'result':{'stopReason':'end_turn'}})
for line in sys.stdin:
    v=json.loads(line);method=v.get('method');kind=v.get('type')
    if mode=='mcp-unavailable' and method in ('session/new','session/load','session/create','session/resume'):
        names={server['name'] for server in v['params']['mcpServers']}
        if 'offline' in names:
            send({'jsonrpc':'2.0','id':v['id'],'error':{'code':-32001,'message':'MCP server "offline" could not connect','data':{'mcpServer':'offline'}}})
            continue
        assert names=={'healthy'}
    if mode.startswith('quota-'):assert method not in ('thread/start','thread/resume','turn/start','session/prompt')
    if mode=='attachments' and (method in ('turn/start','session/prompt','session/send') or kind=='user'):
        assert 'PIPE_ATTACHMENT_OK' in json.dumps(v)
        blocks=v.get('params',{}).get('input',[]) if protocol=='codex' else v.get('params',{}).get('prompt',[]) if protocol=='acp' else v.get('params',{}).get('attachments',[]) if protocol=='zcode' else v['message']['content']
        if protocol=='codex': assert any(b.get('type')=='localImage' and os.path.isfile(b['path']) for b in blocks)
        elif protocol=='claude': assert any(b.get('type')=='image' and b['source']['media_type']=='image/png' for b in blocks)
        elif protocol=='acp': assert any(b.get('type')=='image' and b['mimeType']=='image/png' for b in blocks)
        else: assert any(b.get('kind')=='image' and b['dataBase64'] for b in blocks)
    if method=='initialize':reply(v,{'protocolVersion':1,'authMethods':[{'id':'cursor_login','name':'Cursor Login'}] if mode in ('cursor-auth','cursor-auth-ready') else [],'agentCapabilities':{'loadSession':True,'mcpCapabilities':{'http':True},'promptCapabilities':{'image':True}}})
    elif method=='authenticate':
        assert mode!='cursor-auth-ready', 'Advertised authentication is not a requirement when already logged in'
        assert v['params']['methodId']=='cursor_login';authenticated=True;reply(v,{})
    elif method=='config/read':reply(v,{'config':{'model':'gpt-6.1-sol'} if mode=='free-default' else {}})
    elif method=='account/read':reply(v,{'account':{'type':'chatgpt','planType':'free'} if mode=='free-default' else {'type':'apiKey'}})
    elif method=='account/rateLimits/read':
        if mode=='quota-unavailable':send({'id':v['id'],'error':{'code':-32600,'message':'Rate limits are only available for ChatGPT users'}})
        else:reply(v,{'accountId':'private-id','rateLimits':{'limitId':'codex','primary':{'usedPercent':80,'windowDurationMins':300,'resetsAt':2000000000}}})
    elif method=='model/list':
        if mode=='free-default':
            reply(v,{'data':[{'model':'gpt-6.1-sol','isDefault':True},{'model':'gpt-6-luna'}],'nextCursor':None});continue
        assert mode=='discovery'
        second=v['params'].get('cursor')=='page2'
        reply(v,{'data':[{'model':'fixture-second' if second else 'fixture-model','displayName':'Fixture Second' if second else 'Fixture Model','isDefault':not second,'supportedReasoningEfforts':[{'reasoningEffort':'low'},{'reasoningEffort':'high'}],'defaultReasoningEffort':'high'}], 'nextCursor':None if second else 'page2'})
    elif method=='thread/goal/set':
        assert v['params']['objective']=='fixture objective' and v['params']['origin']=='user'
        reply(v,{'goal':{'status':'active','tokensUsed':0}})
        notify('thread/goal/updated',{'goal':{'status':'active','tokensUsed':0},'threadId':'codex1'})
    elif method in ('thread/start','thread/resume'):
        if mode=='mcp-unavailable':
            servers=v['params']['config']['mcp_servers']
            assert set(servers)=={'healthy','offline'}
            assert all(s['required'] is False and s['startup_timeout_sec']==5 for s in servers.values())
        if mode.startswith('resume-'):
            assert method=='thread/resume' and v['params']['threadId']=='retained-thread'
            if not v['params'].get('excludeTurns'):
                reply(v,{'thread':{'id':'retained-thread','turns':[{'text':'x'*(9*1024*1024)}]}});continue
            if mode in ('resume-slow','resume-cancel'):time.sleep(42)
        if mode=='free-default': assert v['params']['model']=='gpt-6-luna'
        if mode=='goal': assert v['params']['model']=='fixture-native-model'
        if mode.startswith('permission-'):
            expected={'permission-ask':('untrusted','workspace-write'),'permission-auto':('on-request','workspace-write'),'permission-full':('never','danger-full-access')}[mode]
            assert (v['params']['approvalPolicy'],v['params']['sandbox']) == expected
        if mode=='profile':
            assert v['params']['config']['model_provider']=='lumo'
            assert os.environ.get('LUMO_MODEL_KEY','').startswith('lumo-')
            assert os.environ.get('LUMO_MODEL_KEY')!='fixture-secret'
            assert v['params']['config']['model_providers']['lumo']['base_url'].startswith('http://127.0.0.1:')
        reply(v,{'thread':{'id':v['params'].get('threadId','codex1')}})
    elif method=='thread/compact/start':
        reply(v,{})
        notify('turn/completed',{'turn':{'id':'compact-turn','status':'completed'}})
        sys.exit(0)
    elif method in ('session/create','session/resume'):reply(v,{'protocol':{'name':'ZCode Protocol','version':1},'session':{'sessionId':'zcode1'},'messages':[]})
    elif method=='session/subscribe':reply(v,{})
    elif method=='session/read':
        reply(v,{'messages':[{'info':{'messageId':'answer','role':'assistant'},'parts':[{'type':'text','text':'allowed' if mode!='deny' else 'denied'}]}]});sys.exit(0)
    elif method in ('session/new','session/load'):
        acp_session_id=v['params'].get('sessionId','acp1')
        if mode=='cursor-auth' and not authenticated:
            send({'jsonrpc':'2.0','id':v['id'],'error':{'code':-32000,'message':'Authentication required'}});continue
        if mode=='reasoning-antigravity':
            reply(v,{'sessionId':acp_session_id,'models':{'currentModelId':'family:low',
                'availableModels':[{'modelId':f'family:{level}','name':f'Family ({level})'} for level in ['low','high']]}});continue
        if mode=='reasoning-opencode':
            reply(v,{'sessionId':acp_session_id,'models':{'currentModelId':'vendor/plain',
                'availableModels':[{'modelId':model,'name':model} for model in ['vendor/plain','vendor/deep']]}});continue
        if mode.startswith('reasoning-cursor'):
            if mode=='reasoning-cursor-variant-resume':
                assert method=='session/load'
                reasoning_model,reasoning_level='fixture-second','extra.high'
            reply(v,{'sessionId':acp_session_id,'configOptions':cursor_reasoning_options()});continue
        if mode.startswith('reasoning-'):
            if method=='session/load':
                reasoning_model,reasoning_level='fixture-second','extra.high'
            reply(v,{'sessionId':acp_session_id,'configOptions':reasoning_options()});continue
        reply(v,{'sessionId':v['params'].get('sessionId','acp1'),'models':{'availableModels':[{'modelId':'fixture-model','name':'Fixture Model'}]}})
    elif method=='session/set_config_option' and mode.startswith('reasoning-'):
        assert mode not in ('reasoning-cursor-fallback','reasoning-cursor-variant-resume')
        option,value=v['params']['configId'],v['params']['value']
        assert v['params']['sessionId']==acp_session_id
        if option=='agent-model':
            assert value in ('fixture-model','fixture-second') or (mode.startswith('reasoning-cursor') and value=='fixture-plain')
            reasoning_model,reasoning_level=value,'off' if value=='fixture-second' else 'low'
        else:
            assert option=='thinking' and value in [c['value'] for c in reasoning_options()[1]['options']]
            reasoning_level=value
        reply(v,{'configOptions':cursor_reasoning_options() if mode.startswith('reasoning-cursor') else reasoning_options()})
    elif method=='session/set_model':
        reasoning_model=v['params']['modelId']
        reply(v,{})
    elif method in ('turn/start','session/prompt','session/send'):
        assert mode!='discovery'
        assert mode!='reasoning-discovery'
        if mode in ('reasoning-runtime','reasoning-reset'):
            assert reasoning_model=='fixture-second'
            assert reasoning_level==('extra.high' if mode=='reasoning-runtime' else 'off')
        if mode.startswith('reasoning-cursor'):
            assert mode in ('reasoning-cursor-runtime','reasoning-cursor-variant-resume')
            assert reasoning_model=='fixture-second' and reasoning_level=='extra.high'
        if mode=='reasoning-antigravity':
            assert reasoning_model=='family:high'
        if mode=='reasoning-opencode':
            assert reasoning_model=='vendor/deep/high'
        if method=='turn/start':
            if mode=='goal': assert v['params']['effort']=='high'
            reply(v,{'turn':{'id':'turn1'}})
        elif method=='session/send':reply(v,{})
        else:prompt_id=v['id']
        if mode=='crash':sys.exit(9)
        if mode=='cancel':continue
        if mode.startswith('deveco-'):
            assert method=='session/prompt'
            message='Review the product agreements in DevEco Code or run `deveco auth consent` on the server before continuing.'
            if mode=='deveco-service-agreement':
                message='The DevEco Code service agreements changed. Review and accept them before retrying your request.'
            quoted=mode=='deveco-quoted-agreement'
            update={'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':message}}
            if not quoted:
                update['_meta']={'error':{'name':'UnknownError'}}
            notify('session/update',{'sessionId':v['params']['sessionId'],'update':update})
            reply(v,{'stopReason':'end_turn' if quoted else 'refusal','usage':{'inputTokens':0,'outputTokens':0,'totalTokens':0},'_meta':{}})
            continue
        if mode.startswith('antigravity-'):
            antigravity_prompt_count+=1
            assert method=='session/prompt' and antigravity_prompt_count==1
            update=lambda event:notify('session/update',{'sessionId':acp_session_id,'update':event})
            text=lambda chunk:update({'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':chunk}})
            update({'sessionUpdate':'tool_call','toolCallId':'file-edit','title':'Edit fixture','status':'in_progress'})
            update({'sessionUpdate':'tool_call_update','toolCallId':'file-edit','status':'completed'})
            message='Request contains an invalid argument.'
            if mode=='antigravity-rpc-error':
                send({'jsonrpc':'2.0','id':v['id'],'error':{'code':-32603,'message':'Internal error','data':{'error':{'code':400,'status':'INVALID_ARGUMENT','message':message}}}})
            else:
                warning=f'⚠ INVALID_ARGUMENT (code 400): {message}'
                if mode=='antigravity-quoted-warning':text(warning)
                else:text(f'\n{warning}\n')
                if mode=='antigravity-recovered':text('Recovered and completed the work.')
                reply(v,{'stopReason':'cancelled' if mode=='antigravity-cancelled' else 'end_turn'})
            continue
        if mode=='questions':
            questions=[{'id':'first','question':'first','header':'first','options':[{'label':'方案 A'}]},{'id':'second','question':'second','header':'second','options':[{'label':'明天'}]}]
            send({'jsonrpc':'2.0','id':'questions','method':'item/tool/requestUserInput' if protocol=='codex' else 'interaction/requestUserInput','params':{'questions':questions}})
        elif mode in ('allow','deny') or mode.startswith('permission-'):
            if protocol=='codex':notify_method='item/commandExecution/requestApproval';params={'reason':'fixture command','command':['echo','fixture']}
            elif protocol=='zcode':notify_method='interaction/requestPermission';params={'toolName':'fixture','input':{}}
            else:notify_method='session/request_permission';params={'options':[{'kind':'allow_once','optionId':'yes'},{'kind':'reject_once','optionId':'no'}],'toolCall':{'title':'fixture tool'}}
            send({'jsonrpc':'2.0','id':'permission','method':notify_method,'params':params})
        else:
            output()
            if protocol!='zcode':sys.exit(0)
    elif v.get('id')=='questions':
        if protocol=='codex': assert v['result']['answers']=={'first':{'answers':['方案 A']},'second':{'answers':['明天']}}
        else: assert v['result']['content']['answers']=={'first':'方案 A','second':'明天'}
        output()
        if protocol!='zcode':sys.exit(0)
    elif v.get('id')=='permission':
        expected=mode!='deny'
        if protocol=='zcode':
            assert v['result']['decision']==('allow' if expected else 'deny');output();continue
        assert v['result'].get('decision')==('accept' if expected else 'decline') if protocol=='codex' else v['result']['outcome']['optionId']==('yes' if expected else 'no')
        output();sys.exit(0)
    elif kind=='control_request':
        models=[{'value':'fixture-model','displayName':'Fixture Model','supportsEffort':True,'supportedEffortLevels':['low','high','max']}]
        send({'type':'control_response','response':{'subtype':'success','request_id':v['request_id'],'response':{'models':models} if v['request']['subtype']=='supported_models' else {}}})
    elif kind=='user':
        assert mode!='discovery'
        if mode=='reasoning-runtime':
            assert sys.argv[sys.argv.index('--effort')+1]=='high'
        if mode.startswith('permission-'):
            flag={'permission-ask':'default','permission-auto':'acceptEdits','permission-full':'bypassPermissions'}[mode]
            assert sys.argv[sys.argv.index('--permission-mode')+1]==flag
            assert ('--dangerously-skip-permissions' in sys.argv)==(mode=='permission-full')
        send({'type':'system','session_id':'claude1'})
        if mode=='crash':sys.exit(9)
        if mode=='cancel':continue
        if mode == 'claude-indexed-snapshots':
            claude_indexed_snapshots()
            sys.exit(0)
        # Two assistant messages reuse the same block index, as real tool loops do.
        send({'type':'stream_event','event':{'type':'message_start','message':{'id':'msg1'}}})
        send({'type':'stream_event','event':{'type':'content_block_delta','index':0,'delta':{'type':'text_delta','text':'before tool'}}})
        send({'type':'assistant','message':{'id':'msg1','content':[{'type':'text','text':'before tool'}]}})
        if mode=='questions':
            send({'type':'control_request','request_id':'questions','request':{'subtype':'can_use_tool','tool_name':'AskUserQuestion','input':{'questions':[{'question':'first','options':[]},{'question':'second','options':[]}]}}})
        elif mode in ('allow','deny') or mode.startswith('permission-'):send({'type':'control_request','request_id':'permission','request':{'subtype':'can_use_tool','tool_name':'Bash','input':{'command':'echo fixture'}}})
        else:output();sys.exit(0)
    elif kind=='control_response':
        assert v['response']['response']['behavior']==('deny' if mode=='deny' else 'allow')
        if mode=='questions':assert v['response']['response']['updatedInput']['answers']=={'first':'方案 A','second':'明天'}
        output();sys.exit(0)
