"""Test the official macOS app in a disposable, signed-out home."""
import hashlib
import json
import os
from pathlib import Path
import platform
import queue
import subprocess as sp
import tempfile
import threading
import time

arch, checksum = {
    'arm64': ('arm64', '64fbb25bd002d2329ddd542b40b532c8f730d5490a45e9e698d1e007649164da'),
    'x86_64': ('x64', '3d792cbb758fa8089eacd1ce351f6891b08dfa9acc146f923005ebba6fb2b25a'),
}[platform.machine()]
assert platform.system() == 'Darwin'
print(platform.mac_ver(), arch)

def check_session(command, env, work, sid=None):
    with sp.Popen([*command, 'app-server'], cwd=work, env=env, stdin=sp.PIPE,
                  stdout=sp.PIPE, stderr=sp.DEVNULL) as process:
        messages = queue.Queue()
        def collect():
            for line in process.stdout:
                try:
                    messages.put(json.loads(line))
                except ValueError:
                    pass
            messages.put(None)
        threading.Thread(target=collect, daemon=True).start()
        def send(msg):
            process.stdin.write((json.dumps(msg)+'\n').encode())
            process.stdin.flush()
        def rpc(i, method, params):
            send(dict(id=i, method=method, params=params))
            deadline = time.monotonic()+30
            while time.monotonic()<deadline:
                v = messages.get(timeout=30)
                assert v is not None, method+' unexpected EOF'
                if 'method' in v:
                    if 'id' in v:
                        if v['method']=='session/requestRuntimePreferences':
                            send(dict(id=v['id'],result=dict(nativeSearchEnhancementsEnabled=False,
                                memoryEnabled=False,askUserQuestionAutoResolutionEnabled=False)))
                        else:
                            send(dict(id=v['id'],error=dict(code=-32601,message='Unsupported request')))
                elif v.get('id')==i:
                    assert 'error' not in v, (method,v['error'].get('code'))
                    print(method, 'OK')
                    return v['result']
            raise TimeoutError(method)
        try:
            params = dict(workspace=dict(workspacePath=str(work), workspaceKey=str(work)), mcpServers=[])
            if sid:
                v = rpc(1, 'session/resume', dict(params,sessionId=sid))
            else:
                v = rpc(1, 'session/create', dict(params,mode='build',titleGenerationEnabled=False))
            assert v['protocol']['name']=='ZCode Protocol' and v['protocol']['version']==1
            current = v['session']['sessionId']
            assert current and (not sid or sid==current)
            rpc(2,'session/subscribe',dict(sessionId=current,deliveryKind='desktop-continuous'))
            if not sid:
                rpc(5,'session/send',dict(sessionId=current,content='Disposable offline smoke',attachments=[]))
                for _ in range(30):
                    time.sleep(0.5)
                    state = rpc(6,'session/read',dict(sessionId=current,contentProfile='full'))
                    if state.get('projection',{}).get('status') not in ('busy','running','pending','streaming'):
                        break
            else:
                assert 'Disposable offline smoke' in str(v.get('messages',[])), 'saved message missing'
                print('Saved user message restored')
            rpc(3,'session/read',dict(sessionId=current,contentProfile='full'))
            rpc(4,'session/close',dict(sessionId=current))
            return current
        finally:
            process.stdin.close()
            try:
                process.wait(timeout=10)
            except sp.TimeoutExpired:
                process.kill()
                raise
            assert process.returncode == 0, process.returncode

with tempfile.TemporaryDirectory(dir=os.environ['RUNNER_TEMP']) as tmp:
    home = Path(tmp).resolve()
    archive = home/'desktop.zip'
    url = 'https://github.com/zai-org/ZCode/releases/download/v4.0.0/ZCode-4.0.0-mac-'+arch+'.zip'
    sp.run(['curl','--retry','3','-fsSL',url,'-o',archive],check=True)
    assert hashlib.sha256(archive.read_bytes()).hexdigest()==checksum
    print('v4.0.0 SHA-256 OK')
    apps = home/'Applications'
    apps.mkdir()
    sp.run(['/usr/bin/ditto','-x','-k',archive,apps],check=True)
    contents = apps/'ZCode.app/Contents'
    resources = contents/'Resources'
    command = [contents/'MacOS/ZCode', resources/'glm/zcode.cjs']
    metadata = json.loads((resources/'glm/.node-bundle-meta.json').read_bytes())
    assert metadata['platform']=='darwin-'+arch and metadata['runtime']=='electron-node'
    assert metadata['entry']=='zcode.cjs' and (resources/'app.asar').is_file()
    work = home/'空 project'
    work.mkdir()
    env = dict(PATH='/usr/bin:/bin:/usr/sbin:/sbin',HOME=str(home),TMPDIR=tmp,
        ZCODE_DATA_BASE_DIR=str(home/'data'), ELECTRON_RUN_AS_NODE='1',
        ZCODE_APP_SERVER_AUTH_MODE='standalone',
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=str(resources/'config/provider/zcode-builtin.json'))
    started = time.monotonic()
    version = sp.check_output([*command,'--version'],cwd=work,env=env,timeout=20).decode().strip()
    assert version and len(version)<81 and version.isprintable()
    print('Bundled agent version',version,'cold start seconds',round(time.monotonic()-started,2))
    sid = check_session(command,env,work)
    check_session(command,env,work,sid)
    print('Protocol v1 restart/resume passed')
    native = Path('apps/desktop/src-tauri')
    with (native/'src/lib.rs').open('a') as target:
        target.write(Path('.github/zcode_native.rs').read_text())
    with (native/'src/task_inbox.rs').open('a') as target:
        target.write("""
#[test]
fn zcode_desktop_official_bundle_is_eligible_for_automatic_selection() {
    let snapshot = json!({
        "agents":[{"id":"zcode","name":"ZCode","command":"zcode","args":["app-server"],"protocol":"zcode"}],
        "roles":[{"id":"writer","agentId":"zcode","name":"Writer","identity":"Write docs"}]
    });
    let path = "/usr/bin:/bin";
    assert!(crate::resolve_command("zcode", path).is_none());
    let candidates = roles::automatic_candidates(&snapshot, path);
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0]["id"], "writer");
}
""")
    Path('.cargo/config.toml').rename('.cargo/config.local-toml')
    build = dict(os.environ, CARGO_INCREMENTAL='0', CARGO_PROFILE_TEST_DEBUG='0',
                 CARGO_PROFILE_DEV_DEBUG='0', VITE_LUMO_API='https://lumo.example.com')
    compiled = sp.check_output(['cargo','test','--locked','--lib','--no-run',
        '--message-format=json-render-diagnostics'],cwd=native,env=build)
    artifacts = (json.loads(line) for line in compiled.splitlines() if line.startswith(b'{'))
    binaries = [Path(a['executable']) for a in artifacts if a.get('reason')=='compiler-artifact'
        and a.get('executable') and a['target']['name']=='lumo_lib' and a['profile']['test']]
    if not binaries:
        binaries = [f for f in (native/'target/debug/build/lumo').glob('*/out/lumo_lib-*')
                    if f.is_file() and os.access(f,os.X_OK)]
    assert len(binaries)==1, len(binaries)
    clean = dict(PATH=env['PATH'],HOME=str(home),TMPDIR=tmp,ZCODE_DATA_BASE_DIR=str(home/'data'))
    sp.run([binaries[0].resolve(),'zcode_desktop','--test-threads=1','--nocapture'],cwd=work,env=clean,check=True,timeout=90)
