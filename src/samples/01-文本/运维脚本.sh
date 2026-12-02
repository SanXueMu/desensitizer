#!/bin/bash
# 测试数据，全部为虚构
set -e

DB_HOST=10.0.12.34
DB_PWD='Sh@2026pass'
API_TOKEN=tk_shell_1122334455

curl -s -X POST "http://192.168.1.100:8080/api/v1/sync" \
  -H "Authorization: Bearer ${API_TOKEN}" \
  -d '{"phone":"13812345678","owner":"张三"}'

# 通知值班人
echo "已完成，请联系 孙七 15900001111 或 zhao.liu@example.com"
