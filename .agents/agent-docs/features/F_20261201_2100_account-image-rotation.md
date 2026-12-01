---
id: F_20261201_2100_account-image-rotation
title: 单账号 Worker 镜像切换与回滚
type: F
author: Codex
author_email: codex@localhost
modules: [gateway]
files: [gateway/services/migrate_account_worker_image.py, tests/unit_tests/cloud_workspace/test_migrate_account_worker_image.py]
designs: []
design_note: 沿用账号环境绑定、物理回收与单写契约。
---

本机维护命令核对归属、代次、物理回收状态及固定镜像，在原库中原子更新单行配置和请求回执。升级与回滚沿用一个工作卷，实例创建和会话恢复继续使用原生命周期。
