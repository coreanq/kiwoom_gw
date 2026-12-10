/**
 * /kiwoom_gw.py: 에이전트(Muse)가 그대로 내려받아 쓰는 파이썬 클라이언트.
 * 에이전트가 API 호출 코드를 직접 짜지 않게 한다. 표준 라이브러리만 쓰고, 비밀 정보는 없다.
 */

export function clientScript(origin: string): string {
  return String.raw`#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""키움 중계 서버 클라이언트 (Muse 용). 이 파일은 고치지 말고 그대로 쓰세요.

비밀 값은 환경 변수 KIWOOM_GW_CREDENTIAL 하나로만 받습니다.
  값: "<접속 토큰>.<키움 앱 키>.<키움 시크릿 키>" (점 두 개로 이어 붙인 한 값)
  Muse 보안 저장소의 값을 이 변수로 넘기세요. 명령줄, 코드, 파일, 대화에 값을 적지 마세요.
  이 스크립트는 그 값을 화면이나 파일에 쓰지 않습니다.

명령 (결과는 JSON 으로 출력):
  python3 kiwoom_gw.py me                          내 이름, 모의/실전, 권한
  python3 kiwoom_gw.py stock 005930                종목 기본정보
  python3 kiwoom_gw.py balance                     잔고
  python3 kiwoom_gw.py buy 005930 10               시장가 매수 미리보기 (주문은 안 나감)
  python3 kiwoom_gw.py buy 005930 10 75000         지정가 매수 미리보기
  python3 kiwoom_gw.py buy 005930 10 --confirm     실제 주문. 사용자가 미리보기를 승인한 뒤에만
  python3 kiwoom_gw.py sell 005930 10 [가격] [--confirm]   매도 (매수와 같은 방식)
  python3 kiwoom_gw.py conditions                  내 조건식 목록 (영웅문4 에서 저장한 것)
  python3 kiwoom_gw.py search 0                    조건식 seq 로 지금 시점 종목 검색

종료 코드: 0 성공 / 1 서버가 거절 (출력된 error 를 사용자에게 그대로 전함)
           2 사용법이나 비밀 값 문제 / 3 중계 서버 접속 실패
파이썬에서 불러 쓸 때: import kiwoom_gw; kiwoom_gw.balance()  (실패하면 kiwoom_gw.GatewayError)
"""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

BASE = "${origin}/api"
TIMEOUT = 60


class UsageError(Exception):
    pass


class GatewayError(Exception):
    def __init__(self, status, body):
        message = body.get("error") if isinstance(body, dict) and body.get("error") else "HTTP %s" % status
        Exception.__init__(self, message)
        self.status = status
        self.body = body


def _credential():
    value = os.environ.get("KIWOOM_GW_CREDENTIAL", "").strip()
    if not value:
        raise UsageError("환경 변수 KIWOOM_GW_CREDENTIAL 이 없습니다. Muse 보안 저장소의 통합 키(초대 화면에서 만든 접속토큰.앱키.시크릿 한 값)를 이 변수로 넘기세요.")
    return value


def _call(method, path, body=None):
    headers = {
        "Authorization": "Bearer " + _credential(),
        "Accept": "application/json",
        "User-Agent": "kiwoom-gw-client/1",
    }
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as res:
            return json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(raw)
        except ValueError:
            parsed = {"error": "HTTP %d: %s" % (e.code, raw[:200])}
        raise GatewayError(e.code, parsed)
    except (urllib.error.URLError, OSError) as e:
        raise GatewayError(0, {"error": "중계 서버에 접속하지 못했습니다: %s" % e})


def me():
    """내 이름, mode(mock=모의투자, real=실전), permissions"""
    return _call("GET", "/me")


def stock(code):
    """종목 기본정보. code 는 6자리 종목코드 (예: "005930")"""
    return _call("GET", "/stocks/" + urllib.parse.quote(str(code), safe=""))


def balance():
    """잔고. truncated 가 true 면 보유 종목 목록이 잘린 것"""
    return _call("GET", "/balance")


def _order(side, code, qty, price=None, confirm=False):
    body = {"code": str(code), "qty": int(qty), "type": "market" if price is None else "limit"}
    if price is not None:
        body["price"] = int(price)
    if confirm:
        body["confirm"] = True
    return _call("POST", "/orders/" + side, body)


def buy(code, qty, price=None, confirm=False):
    """매수. price 가 없으면 시장가, 있으면 지정가(원).
    confirm=False 면 미리보기만 돌아오고 주문은 나가지 않는다.
    미리보기를 사용자에게 보여 주고 승인을 받은 뒤에만 같은 값으로 confirm=True 를 보낸다."""
    return _order("buy", code, qty, price, confirm)


def sell(code, qty, price=None, confirm=False):
    """매도. buy() 와 같은 방식 (confirm=False 면 미리보기만)"""
    return _order("sell", code, qty, price, confirm)


def conditions():
    """영웅문4 에 저장된 내 조건식 목록: {"conditions": [{"seq", "name"}]}"""
    return _call("GET", "/conditions")


def condition_search(seq):
    """조건식 seq 로 지금 시점 종목을 한 번 검색 (실시간 감시 아님)"""
    return _call("POST", "/conditions/" + urllib.parse.quote(str(seq), safe="") + "/search")


def _print(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, indent=2) + "\n")


def _warn_if_unknown(body):
    if isinstance(body, dict) and body.get("outcome") == "unknown":
        sys.stderr.write("주의: 주문 접수 여부를 모릅니다. 다시 주문하지 말고 balance 로 잔고를 먼저 확인한 뒤 사용자에게 물어보세요.\n")


def main(argv):
    confirm = "--confirm" in argv
    args = [a for a in argv if a != "--confirm"]
    cmd, rest = (args[0], args[1:]) if args else ("", [])
    try:
        if confirm and cmd not in ("buy", "sell"):
            raise UsageError("--confirm 은 buy, sell 에만 씁니다.")
        if cmd == "me" and not rest:
            result = me()
        elif cmd == "stock" and len(rest) == 1:
            result = stock(rest[0])
        elif cmd == "balance" and not rest:
            result = balance()
        elif cmd in ("buy", "sell") and len(rest) in (2, 3):
            try:
                qty = int(rest[1])
                price = int(rest[2]) if len(rest) == 3 else None
            except ValueError:
                raise UsageError("수량과 가격은 정수로 넣으세요 (예: buy 005930 10 75000).")
            result = _order(cmd, rest[0], qty, price, confirm)
        elif cmd == "conditions" and not rest:
            result = conditions()
        elif cmd == "search" and len(rest) == 1:
            result = condition_search(rest[0])
        else:
            raise UsageError(__doc__)
    except UsageError as e:
        sys.stderr.write("%s\n" % e)
        return 2
    except GatewayError as e:
        _print(e.body)
        _warn_if_unknown(e.body)
        return 3 if e.status == 0 else 1
    _print(result)
    _warn_if_unknown(result)
    return 0


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    sys.exit(main(sys.argv[1:]))
`;
}
