#!/usr/bin/env bash
# smoke test: run after `docker compose up -d --build`
set -e
check() { [ "$1" = "$2" ] && echo "ok   $3" || { echo "FAIL $3 (got $1, want $2)"; exit 1; }; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
J='Content-Type: application/json'

check "$(code -X POST localhost:8101/orders -H "$J" -d '{"product_id":1,"quantity":2,"amount":50}')" 201 "orders: create"
check "$(code -X POST localhost:8102/reservations -H "$J" -d '{"order_id":900001,"product_id":1,"quantity":2}')" 201 "inventory: reserve"
check "$(code -X POST localhost:8102/reservations -H "$J" -d '{"order_id":900002,"product_id":3,"quantity":1}')" 409 "inventory: out of stock"
check "$(code -X DELETE localhost:8102/reservations/900001)" 200 "inventory: release (compensation)"
check "$(curl -s localhost:8102/products | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["stock"])')" 10 "inventory: stock restored"
check "$(code -X POST localhost:8103/payments -H "$J" -d '{"order_id":900001,"amount":50}')" 201 "payment: charge"
check "$(code -X POST localhost:8103/payments -H "$J" -d '{"order_id":900002,"amount":5000}')" 402 "payment: declined"
check "$(code -X POST localhost:8103/payments/900001/refund)" 200 "payment: refund (compensation)"
check "$(code -X PATCH localhost:8101/orders/1 -H "$J" -d '{"status":"CANCELLED"}')" 200 "orders: cancel"
check "$(code -X POST localhost:8104/notifications -H "$J" -d '{"order_id":900001,"message":"order cancelled"}')" 201 "notification: send"

# checkout saga scenarios: (body, expected saga status)
saga() {  # checkout runs in the background: start it, then poll until it leaves RUNNING
  local id; id=$(curl -s -X POST localhost:8105/checkout -H "$J" -d "$1" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  for _ in $(seq 50); do
    s=$(curl -s localhost:8105/sagas/$id | python3 -c 'import json,sys;print(json.load(sys.stdin)["status"])')
    [ "$s" != RUNNING ] && { echo "$s"; return; }; sleep 0.1
  done; echo TIMEOUT
}
stock() { curl -s localhost:8102/products | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["stock"])'; }
before=$(stock)
check "$(saga '{"product_id":1,"quantity":1,"amount":10}')" COMPLETED "saga: happy path"
check "$(saga '{"product_id":1,"quantity":1,"amount":10,"fail":["payment"]}')" FAILED_PAYMENT "saga: inventory ok, payment fails"
check "$(saga '{"product_id":1,"quantity":1,"amount":10,"payment_first":true,"fail":["inventory"]}')" FAILED_INVENTORY "saga: paid, inventory fails"
paid_oid=$(curl -s localhost:8105/sagas | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["order_id"])')
check "$(curl -s localhost:8103/payments/$paid_oid | python3 -c 'import json,sys;print(json.load(sys.stdin)["status"])')" CHARGED "saga: no compensation, payment stays charged"
check "$(saga '{"product_id":1,"quantity":1,"amount":10,"fail":["notification"]}')" FAILED_NOTIFICATION "saga: paid, notification fails"
check "$(saga '{"product_id":1,"quantity":1,"amount":5000}')" FAILED_PAYMENT "saga: payment declined"
check "$(saga '{"product_id":1,"quantity":1,"amount":10,"fail":["orders"]}')" FAILED_ORDERS "saga: orders down"
check "$(stock)" $((before - 4)) "saga: no compensation, failed sagas keep stock reserved"
check "$(curl -s localhost:8101/orders/$paid_oid | python3 -c 'import json,sys;print(json.load(sys.stdin)["status"])')" PENDING "saga: failed order left PENDING"

# --- temporal saga checkout (:8106) ---
run() {  # start a temporal checkout, poll until status != RUNNING, print the final state JSON
  local id; id=$(curl -s -X POST localhost:8106/checkout -H "$J" -d "$1" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  for _ in $(seq 100); do
    s=$(curl -s localhost:8106/runs/$id)
    [ "$(echo "$s" | python3 -c 'import json,sys;print(json.load(sys.stdin)["status"])')" != RUNNING ] && { echo "$s"; return; }
    sleep 0.2
  done; echo '{"status":"TIMEOUT","log":[]}'
}
field() { python3 -c "import json,sys;d=json.load(sys.stdin);print($1)"; }
r=$(run '{"product_id":1,"quantity":1,"amount":10}')
check "$(echo "$r" | field 'd["status"]')" COMPLETED "temporal: happy path"
r=$(run '{"product_id":1,"quantity":1,"amount":10,"fail":{"payment":"flaky"}}')
check "$(echo "$r" | field 'd["status"]')" COMPLETED "temporal: flaky payment recovers"
check "$(echo "$r" | field '[e["attempts"] for e in d["log"] if e["action"]=="charge_payment"][0]')" 2 "temporal: flaky payment took 2 attempts"
stock() { curl -s localhost:8102/products | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["stock"])'; }
before=$(stock)
r=$(run '{"product_id":1,"quantity":1,"amount":10,"fail":{"payment":"fail"}}')
check "$(echo "$r" | field 'd["status"]')" COMPENSATED "temporal: payment fails -> compensated"
check "$(echo "$r" | field '[e["attempts"] for e in d["log"] if e["action"]=="charge_payment"][0]')" 1 "temporal: injected fail is not retried"
check "$(echo "$r" | field '[e["action"] for e in d["log"] if e["kind"]=="compensation"]')" "['refund_payment', 'release_stock', 'cancel_order']" "temporal: compensations ran in reverse order"
check "$(stock)" "$before" "temporal: stock restored"
r=$(run '{"product_id":1,"quantity":1,"amount":10,"fail":{"inventory":"fail"}}')
check "$(echo "$r" | field 'd["status"]')" COMPENSATED "temporal: inventory fails -> compensated"
check "$(echo "$r" | field '[e["action"] for e in d["log"]]')" "['create_order', 'reserve_stock', 'release_stock', 'cancel_order']" "temporal: payment never attempted"
r=$(run '{"product_id":1,"quantity":1,"amount":10,"fail":{"notification":"fail"}}')
check "$(echo "$r" | field 'd["status"]')" COMPLETED_WITH_WARNINGS "temporal: notification fails -> warning"
check "$(curl -s localhost:8101/orders/$(echo "$r" | field 'd["order_id"]') | field 'd["status"]')" APPROVED "temporal: order stays approved"
r=$(run '{"product_id":1,"quantity":1,"amount":5000}')
check "$(echo "$r" | field 'd["status"]')" COMPENSATED "temporal: declined payment -> compensated"
check "$(echo "$r" | field '[e["attempts"] for e in d["log"] if e["action"]=="charge_payment"][0]')" 1 "temporal: 402 not retried"
check "$(curl -s localhost:8103/payments/$(echo "$r" | field 'd["order_id"]') | field 'd["status"]')" DECLINED "temporal: declined payment not refunded"
r=$(run '{"product_id":1,"quantity":1,"amount":10,"fail":{"orders":"fail"}}')
check "$(echo "$r" | field 'd["status"]')" FAILED "temporal: order creation fails -> nothing to undo"
