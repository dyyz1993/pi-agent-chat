const test = require("node:test");
const assert = require("node:assert/strict");
const { subtotal, shipping, total, formatPrice, applyCoupon } = require("../cart");

test("空购物车小计为 0", () => {
  assert.equal(subtotal([]), 0);
});

test("小计按单价乘数量累加", () => {
  assert.equal(subtotal([{ price: 30, qty: 2 }, { price: 15, qty: 1 }]), 75);
});

test("有商品就收 10 元运费", () => {
  assert.equal(shipping(50), 10);
});

test("空购物车不收运费", () => {
  assert.equal(shipping(0), 0);
});

test("总价 = 小计 + 运费", () => {
  assert.equal(total([{ price: 30, qty: 2 }]), 70);
});

test("价格后面带「元」", () => {
  assert.equal(formatPrice(70), "70 元");
});

test("优惠券直接减", () => {
  assert.equal(applyCoupon(70, { off: 20 }), 50);
});

test("优惠券不会把价格减成负数", () => {
  assert.equal(applyCoupon(10, { off: 20 }), 0);
});
