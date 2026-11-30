# 上传到 Git 与版本发布

这份说明按当前仓库状态写：`workbench-open` 已经有 `.git`、分支 `main`、已有提交、标签 `v0.1.0` 和 `v0.2.0`，但还没有配置远程仓库。**不要重新 `git init`**，否则会把现有历史覆盖掉。

只上传 `D:\work_zone\workbench-open` 这个目录，不要上传外层 `work_zone` 的真实数据、`runtime`、`QQ_files`、`collector/output`、`.env`。

## 1. 先在平台上建空仓库

GitHub 或 Gitee 都可以。新建时：

- 仓库名随意，例如 `workbench-open`。
- **不要**勾选“添加 README / .gitignore / License”，保持空仓库。
- 公开或私有都行；如果仓库里有你不想公开的内容，选私有。

建完后会得到一个仓库地址，形如：

- GitHub：`https://github.com/<你的用户名>/workbench-open.git`
- Gitee：`https://gitee.com/<你的用户名>/workbench-open.git`

## 2. 配置远程地址

在 PowerShell 里：

```powershell
cd <你的仓库目录>\workbench-open
git remote add origin https://github.com/<你的用户名>/workbench-open.git
git remote -v
```

`git remote -v` 应能看到 `origin` 的 fetch/push 两行。如果提示 `remote origin already exists`，说明之前配过，用下面这句改地址：

```powershell
git remote set-url origin https://github.com/<你的用户名>/workbench-open.git
```

## 3. 认证：HTTPS 或 SSH 二选一

### 方式 A：HTTPS + 令牌（最容易理解）

GitHub 从 2021 年起不再接受账号密码推送，必须用 **Personal Access Token（PAT）** 代替密码。

1. GitHub：右上角头像 → Settings → Developer settings → Personal access tokens → Tokens (classic) → Generate new token。勾 `repo` 权限，生成后立刻复制，页面关掉就看不到。
2. Gitee：设置 → 私人令牌 → 生成新令牌，勾选仓库读写权限。
3. 第一次 `git push` 时，用户名填平台用户名，密码粘贴令牌。

也可以安装 **Git Credential Manager**（Windows 版 Git 通常自带），第一次推送会弹浏览器登录，之后自动记住，不用手动粘令牌。

### 方式 B：SSH 密钥（配一次，长期省事）

```powershell
ssh-keygen -t ed25519 -C "你的邮箱"
```

一路回车，默认生成在 `C:\Users\<你>\.ssh\id_ed25519` 和 `.pub`。查看公钥并复制：

```powershell
Get-Content $env:USERPROFILE\.ssh\id_ed25519.pub
```

把输出的一整行加到平台：

- GitHub：Settings → SSH and GPG keys → New SSH key。
- Gitee：设置 → SSH 公钥。

测试：

```powershell
ssh -T git@github.com
ssh -T git@gitee.com
```

然后把远程地址改成 SSH：

```powershell
git remote set-url origin git@github.com:<你的用户名>/workbench-open.git
```

## 4. 首次推送

先确认没有把不该传的东西加进来：

```powershell
git status --short
git ls-files | Select-String 'workbench/data|collector/output|\.env|runtime|QQ_files'
```

最后一条应该没有输出。然后：

```powershell
git push -u origin main
```

看到 `main -> main` 就成功了。之后日常只需要 `git push`。

如果平台建仓库时手滑勾了 README，推送会提示 rejected。不要 `--force`，先：

```powershell
git pull --rebase origin main
git push -u origin main
```

## 5. 版本基线怎么维护

当前 `v0.1.0` 是旧基线；本轮功能对应 `v0.2.0`。发布前：

```powershell
# 1. 确认 package.json 的 version 已改为 0.2.0，CHANGELOG.md 已写
# 2. 跑一遍检查和示例
npm run demo
npm run check

# 3. 提交
git add -A
git commit -m "feat: 例程归档、分页与收集器全学院"

# 4. 打发布标签
git tag -a v0.2.0 -m "v0.2.0：例程运行归档、文件/归档分页、收集器全学院"

# 5. 推代码和标签
git push origin main
git push origin v0.2.0
```

以后修小 bug 的建议：

- 小修：直接在 `main` 提交，补一个 `v0.2.1` 标签。
- 不确定的改动：开分支 `fix/xxx`，验证通过再合并回 `main`，不要直接在 `main` 上改一半。
- 每修一个用户能感知的问题，就在 `CHANGELOG.md` 加一行；标签只打经过 `npm run check` 的提交。

## 6. 用图形界面也行

不想敲命令，可以用 **GitHub Desktop** 或 **Gitee 的图形客户端**：

1. 客户端里选择“Add existing repository”，指向 `D:\work_zone\workbench-open`。
2. 在客户端里 Publish repository / 推送。
3. 登录、授权都在客户端里完成，助手不需要接触你的账号。

## 7. 不要做的事

- 不要把外层 `work_zone` 整个目录推到公开仓库；那里有真实任务库、QQ 文件、日志和本机配置。
- 不要把 `.env`、Token、Cookie、QQ 密码、联系人表提交进去。
- 不要在公开仓库里保留真实学院名、姓名、学号、群号；提交前用 `git grep` 搜一遍。
- 不要为了“干净”执行 `git filter-branch` 或强推；历史一旦改写，别人拉取会冲突。

