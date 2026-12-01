---
id: F_20261201_1600_qa-account-recovery
title: 专属测试账号的本机密码重置
type: F
author: Codex
author_email: codex@localhost
modules: [gateway]
files: [gateway/auth/accounts.py, gateway/auth/reset_test_password.py, tests/unit_tests/cloud_workspace/test_operator_password_reset.py]
designs: []
design_note: 用户批准的验收账号运维功能，沿用现有账号与实例归属契约。
---

本机运维命令从账号服务的私有配置核对 authority、数据库和明确列出的测试主体。重置密码与撤销现有登录同事务提交。登录签发比对先前验证的密码哈希，避免旧密码在重置后获得新令牌。HTTP 认证接口保持既有白名单。定向测试覆盖两次登录、另一主体、目标不符、无效密码、并发登录与命令回执。
