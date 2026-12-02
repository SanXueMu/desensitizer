# -*- coding: utf-8 -*-
# 测试数据，全部为虚构
import requests

API = "http://172.16.0.5:8443/api/v1/push"
TOKEN = "tk_py_5566778899"
PASSWORD = "Py@2026secret"

def push():
    payload = {
        "name": "张三",
        "mobile": "13812345678",
        "idCard": "110101199001011234",
        "email": "zhangsan@example.com",
    }
    return requests.post(API, json=payload,
                         headers={"Authorization": "Bearer " + TOKEN})


# 本地调试时直连 192.168.1.100
# 有问题联系 王五 13700000003
