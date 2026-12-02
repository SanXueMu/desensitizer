// 测试数据，全部为虚构
const CONFIG = {
  baseUrl: 'http://192.168.1.100:8080',
  apiKey: 'sk-js-abcdef123456',
  password: 'Js@2026demo',
};

// 演示账号：demo / 13900000002 / demo@example.com
export function submit(form) {
  return fetch(CONFIG.baseUrl + '/api/v1/submit', {
    method: 'POST',
    headers: { 'X-Api-Key': CONFIG.apiKey },
    body: JSON.stringify({
      owner: '李四',
      phone: '13900000002',
      address: '北京市朝阳区建国路1号',
      card: '6222021234567890123',
      remark: form.remark,
    }),
  });
}

// 测试环境车牌 京A12345，仅用于 UI 演示
