// 页面逻辑：商品列表 + 购物车，计算都走 cart.js。
/* global cart */
const products = [
  { id: "mug", name: "马克杯", price: 45 },
  { id: "notebook", name: "笔记本", price: 30 },
  { id: "pen", name: "钢笔", price: 120 },
];

const cartItems = [];

function render() {
  document.getElementById("products").innerHTML = products
    .map((p) => `<li>${p.name} · ${cart.formatPrice(p.price)} <button data-add="${p.id}">加入购物车</button></li>`)
    .join("");
  document.getElementById("cart-items").innerHTML = cartItems
    .map((item) => `<div>${item.name} × ${item.qty} · ${cart.formatPrice(item.price * item.qty)}</div>`)
    .join("");
  const total = cart.total(cartItems);
  document.getElementById("cart-total").textContent = cartItems.length ? `合计（含运费）：${cart.formatPrice(total)}` : "购物车是空的";
}

document.getElementById("products").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-add]");
  if (!button) return;
  const product = products.find((p) => p.id === button.dataset.add);
  const line = cartItems.find((item) => item.id === product.id);
  if (line) line.qty += 1;
  else cartItems.push({ ...product, qty: 1 });
  render();
});

document.getElementById("checkout").addEventListener("click", () => {
  alert("演示项目，没有结算");
});

render();
