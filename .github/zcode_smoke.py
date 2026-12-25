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
    version = sp.check_output([*command,'--version'],cwd=work,env=env,timeout=7).decode().strip()
    assert version and len(version)<81 and version.isprintable()
    print('Bundled agent version',version)
    sid = check_session(command,env,work)
    check_session(command,env,work,sid)
    print('Protocol v1 restart/resume passed')
