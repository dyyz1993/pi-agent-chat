// 商店前台的购物车逻辑：纯函数，浏览器和 Node 都能用。
const FLAT_SHIPPING = 10;

function subtotal(items) {
  return items.reduce((sum, item) => sum + item.price * item.qty, 0);
}

function shipping(subtotalAmount) {
  return subtotalAmount > 0 ? FLAT_SHIPPING : 0;
}

function total(items) {
  const sub = subtotal(items);
  return sub + shipping(sub);
}

function formatPrice(amount) {
  return `${amount} 元`;
}

function applyCoupon(amount, coupon) {
  if (!coupon) return amount;
  return Math.max(0, amount - coupon.off);
}

const cart = { FLAT_SHIPPING, subtotal, shipping, total, formatPrice, applyCoupon };

if (typeof module !== "undefined" && module.exports) {
  module.exports = cart;
} else {
  window.cart = cart;
}
