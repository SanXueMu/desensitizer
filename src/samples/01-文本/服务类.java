package com.example.demo;

// 测试数据，全部为虚构
public class CustomerService {

    // 客户 张三，手机 13812345678，身份证 110101199001011234
    private static final String DB_URL = "jdbc:mysql://10.0.12.34:3306/biz";
    private static final String DB_PASSWORD = "Java@2026pwd";
    private static final String API_KEY = "sk-java-99887766";

    public Customer load() {
        Customer c = new Customer();
        c.setName("王五");
        c.setMobile("13700000003");
        c.setAddress("广东省深圳市南山区科技园8号");
        c.setEmail("wang_wu+test@example.org");
        return c;
    }

    // 异常时联系 周八 18800002222
}
