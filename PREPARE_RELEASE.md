# GCE 发布与维护

当前地址为 [对黑助手](https://34-94-118-19.sslip.io:8443/)。`http://34.94.118.19/` 会跳转到该地址。443 留给已有服务。公网地址若改变，需同步调整 `gcp.json`、Nginx 和证书。先在 GCE 核对外部 IP 是否保留。

## 本地发布

- Windows 双击 `一键发布到GCP.bat`。其他环境运行 `bash deploy.sh` 或 `python3 deploy_gcp.py`。
- 本机需要 Python 3.8+、OpenSSH、已验证主机密钥的 SSH 别名 `gcp-pro`。服务器需要 Python 3、rsync、Node、flock、现有项目目录及免交互 sudo。本地扫描新录像需要 Windows 解析器 `mantatool/parse.exe` 及对应的 manta 源码。
- `python release_preflight.py` 只做离线检查。`python deploy_gcp.py --dry-run` 在本机构建并校验公开文件。`--pull-only` 只拉回线上比赛和头像缓存。`--no-avatar-refresh` 跳过 Steam 请求。
- `一键打开网页.bat` 在 `state/preview/` 生成本地预览，关闭 AI 和上传。私有目录不能作为公网网站目录。

发布脚本先核对 GCE 上的比赛指纹，补回网页上传的比赛，再扫描本机、生成统计和网页。双端同时改动同一比赛会中止。保留本地 `json/`、`state/` 备份，再对比 GCE 上的对应文件。构建期间云端若有新比赛，重新运行发布即可。

脚本通过 SSH 传输变更内容，服务端在发布锁内复查文件指纹，以 rsync 更新生成器、配置和静态站。只在固定网页目录清理过期资源，并保留 `.well-known/`。Node 入口改动时自动校验并重启对应服务。普通网页更新不重启 Nginx。Go 解析器、systemd、Nginx 配置与密钥由管理员单独维护。

## 服务器布局

| 路径 | 用途 |
| --- | --- |
| `/var/www/dota-inhouse/` | 唯一公开站点目录，静态网页与 ACME 验证文件 |
| `/opt/dota-inhouse/` | root 管理的程序、Linux 解析器和配置。docs、json、state 为兼容生成器的链接 |
| `/var/lib/dota-inhouse/` | 私有 json、state、uploads，发布锁位于 state/.publish.lock |
| `/etc/dota-inhouse/` | root 管理的 ai.env 与 upload.env，权限 0600 |

`dota-ai` 监听 127.0.0.1:9000，从 ai.env 获取 `DEEPSEEK_API_KEY`。`dota-upload` 监听 127.0.0.1:8099，从 upload.env 获取 `UPLOAD_CODE`，可设置 `STEAM_WEB_API_KEY`。切换服务器前备份私有数据及配置，恢复后核验场次、头像缓存、解析器执行权限和服务账户写权限。

## 运维核对

- 站点配置位于 `deploy/nginx/`，服务位于 `deploy/systemd/`。任何 Nginx 配置更改都用 `sudo nginx -t && sudo systemctl reload nginx` 生效。保留 TCP 80 的 ACME 验证和 TCP 8443 的 HTTPS。
- Certbot 通过 `certbot.timer` 自动续签。验证命令为 `sudo certbot renew --cert-name 34-94-118-19.sslip.io --dry-run --run-deploy-hooks`。成功钩子见 `deploy/renew-dota-inhouse.sh`。
- 检查 `systemctl is-active nginx dota-ai dota-upload certbot.timer`、`curl -fsS http://127.0.0.1:8099/health` 及公网 `/api/upload/health`。页面的 `MATCH_COUNT` 应与服务一致。
- 以后切换域名时，调整公开网址、证书、续签钩子和 Nginx 域名。浏览器继续通过同源路径访问两个 API。若接入代理，仅信任代理方公布的地址段提供的客户端 IP。
- GCP Billing 可设置 5–10 美元的预算提醒。提醒没有停机或封顶功能，DeepSeek 用量另行计费。上线后用中国大陆手机网络关闭代理测试实际加载速度。

## 回归测试

```sh
python -B -m unittest discover -s tests
node --test tests/player_profiles.test.cjs tests/roll_engine.test.cjs tests/roll_ai.test.cjs
```
