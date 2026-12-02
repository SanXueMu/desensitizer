const fs = require('fs');
const { webcrypto: crypto } = require('crypto');
const crypto2 = require('crypto');
function hex(b){ return Buffer.from(b).toString('hex'); }
(async () => {
  const kp = await crypto.subtle.generateKey({name:'ECDSA', namedCurve:'P-256'}, true, ['sign','verify']);
  const pubJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  const privJwk = await crypto.subtle.exportKey('jwk', kp.privateKey);

  const payloadPath = '/Users/passions/projects/zth/desensitizer/dist/脱敏工具v3.4/脱敏工具v3.4.html';
  let src = fs.readFileSync(payloadPath, 'utf8');
  // 造一个 v3.5 载荷：改 title + 加可见标记
  let v35 = src.replace('<title>脱敏工具 v3.4</title>', '<title>脱敏工具 v3.5</title>');
  v35 = v35.replace('</body>', '<div style="position:fixed;right:8px;bottom:8px;font:11px sans-serif;color:#0a0">PAYLOAD-3.5</div></body>');
  fs.writeFileSync('/tmp/upd/payload-3.5.html', v35, 'utf8');
  const payloadBytes = Buffer.from(v35, 'utf8');
  const payloadSha = crypto2.createHash('sha256').update(payloadBytes).digest('hex');

  const manifest = {
    version: '3.5.0',
    date: '2026-11-27',
    notes: '修正 .wps / 非 97-2003 .doc / RTF / 网页格式文档识别（按真实内容判断）。',
    mandatoryBelow: '3.0.0',
    payload: { file: 'desensitizer-payload.html', sha256: payloadSha, size: payloadBytes.length },
    minShell: '3.4.0'
  };
  const manifestText = JSON.stringify(manifest, null, 2);
  fs.writeFileSync('/tmp/upd/manifest.json', manifestText, 'utf8');
  const sig = await crypto.subtle.sign({name:'ECDSA', hash:'SHA-256'}, kp.privateKey, Buffer.from(manifestText,'utf8'));
  fs.writeFileSync('/tmp/upd/manifest.sig', hex(sig), 'utf8');

  fs.writeFileSync('/tmp/upd/pubkey.json', JSON.stringify({kty:pubJwk.kty, crv:pubJwk.crv, x:pubJwk.x, y:pubJwk.y}, null, 2));
  fs.writeFileSync('/tmp/upd/privkey.json', JSON.stringify(privJwk));
  console.log('payload bytes', payloadBytes.length, 'sha256', payloadSha);
  console.log('manifest bytes', Buffer.byteLength(manifestText), 'sig', hex(sig).length/2, 'B');
  console.log('pubkey', JSON.stringify({x:pubJwk.x.slice(0,12)+'...', y:pubJwk.y.slice(0,12)+'...'}));
})();
