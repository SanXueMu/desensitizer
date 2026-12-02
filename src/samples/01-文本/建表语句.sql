-- 测试数据，全部为虚构
CREATE TABLE customer (
  id          BIGINT PRIMARY KEY,
  name        VARCHAR(32),
  phone       VARCHAR(16),
  id_card     VARCHAR(20),
  address     VARCHAR(128)
);

INSERT INTO customer VALUES (1, '张三', '13812345678', '110101199001011234', '浙江省杭州市西湖区文三路100号');
INSERT INTO customer VALUES (2, '李四', '13900000002', '31010119851212345X', '北京市朝阳区建国路1号');
INSERT INTO customer VALUES (3, '王五', '13700000003', '440301199203045678', '广东省深圳市南山区科技园8号');

-- 迁移用的临时账号
-- host: 10.0.12.34  user: migrator  password=Migrate@2026
