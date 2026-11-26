mod app_scheme;
mod boot_marks;
mod commands;
mod cli_install;
mod crash;
mod dev_server;
mod external_urls;
mod footprint;
mod helper;
mod keychain;
mod links;
mod menu;
#[cfg(target_os = "macos")]
mod notifications;
mod plugin_scheme;
mod reset_stage;
mod tray;
mod webviews;
mod webview_target;
#[cfg(feature = "agent-automation")]
mod webview_diagnostics;
mod overlays;

#[cfg(all(feature = "agent-automation", not(debug_assertions)))]
compile_error!(
    "agent-automation is a local debug feature and cannot be included in a release build"
);

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use app_scheme::{Source, APP_ORIGIN, APP_SCHEME, MAPPED_SCHEMES};
use commands::Shell;
use helper::{Handshake, Helper, Launch, Signal};
use plugin_scheme::{Frames, PLUGIN_SCHEME};
use webviews::Webviews;

// The Rust shell: the window, the app scheme, the menu and lifecycle, native dialogs, the OS keychain,
// and helper supervision. The helper process, the renderer bridge, and the node are TypeScript. See
// docs/shell.md.
//
// Boot waits for the helper and no further. `setup` blocks until the helper prints its ready line,
// which it does once it is listening, and the window opens on that. The node's own boot runs behind
// the window and arrives as a `node-status` push, so the shell draws its persisted cache instead of
// waiting a few hundred milliseconds for a node it will then re-read anyway
// (docs/shell/process.md § The shell process). What the window still cannot open
// without is the helper: the renderer's first question is which nodes there are, and the fleet is the
// helper's file.

/// The wire version both ends of the stdin handshake agree on.
const HELPER_PROTOCOL: u32 = 1;

/// A release build is a packaged one. It decides which roots the helper is pointed at, the
/// application data directory or the checkout, and nothing else.
pub(crate) const PACKAGED: bool = !cfg!(debug_assertions);

/// The Vite dev server to proxy the renderer from, when there is one. See src/app_scheme.rs for why
/// dev is proxied rather than loaded directly.
fn dev_server() -> Option<String> {
    dev_server_for(PACKAGED, || std::env::var("ACORN_DEV_SERVER").ok())
}

/// A release build never reads the variable. Otherwise anyone who can set a packaged app's
/// environment could serve its privileged renderer from their own origin, with inline script
/// allowed. Both dev launchers run debug builds, so they keep it.
fn dev_server_for(packaged: bool, read: impl FnOnce() -> Option<String>) -> Option<String> {
    if packaged {
        return None;
    }
    read().filter(|value| !value.is_empty())
}

pub fn run() {
    boot_marks::start();
    let reset_options = reset_stage::options_from_args().unwrap_or_else(|error| {
        eprintln!("[reset] {error}");
        std::process::exit(2);
    });
    let reset_mode = reset_options.is_some();
    // The login item's launch, in tray mode: the tray and no window.
    let hidden = std::env::args().any(|arg| arg == tray::HIDDEN_ARG);
    // Read once, at the top, because the window and the scheme handler both need it. A runtime
    // variable rather than a compile-time one, so a stale cargo cache cannot bake the wrong answer
    // into a binary.
    let dev_server = dev_server();
    // The helper's port, shared with the scheme handler. The handler is registered before the app
    // runs and the port is not known until the helper is up, so it is read per response. By the time
    // index.html is asked for, the window exists, which means the helper is ready.
    let helper_port = Arc::new(RwLock::new(0u16));

    let scheme_port = helper_port.clone();
    let scheme_dev = dev_server.clone();
    // Read before the app runs, because the scheme handler cannot ask for state it does not have.
    let frames: Arc<RwLock<Option<Frames>>> = Arc::new(RwLock::new(None));
    let scheme_frames = frames.clone();
    let scheme_reset_mode = reset_mode;

    let mut builder = tauri::Builder::default();

    #[cfg(not(feature = "agent-automation"))]
    {
        // A fixture reset uses an incognito webview and a disposable root. It must be able to run
        // beside an installed Acorn without waking or touching that installation.
        if !reset_options.as_ref().is_some_and(|options| options.fixture) {
            // The data root's exclusive lock in the node is the real mutual exclusion. This makes a second
            // launch open or focus the window instead of failing on that lock.
            builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
                if !argv.iter().any(|arg| arg == tray::HIDDEN_ARG) {
                    ensure_window(app);
                }
            }));
        }
    }

    #[cfg(feature = "agent-automation")]
    {
        builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    }

    builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        // The bridge handles external links itself. The plugin's default click interceptor
        // invokes an opener command the renderer has no permission to call and cancels the link.
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        // The renderer never invokes this plugin's own commands — capabilities/default.json grants it
        // nothing — so it is here only to give src/commands.rs `app.notification()`.
        .plugin(tauri_plugin_notification::init())
        // A LaunchAgent on macOS rather than a login item, because only a LaunchAgent passes arguments.
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec![tray::HIDDEN_ARG])))
        // Every webview asks here, child browser webviews included. With no handler, wry grants the
        // mic and camera to any page that asks. See docs/shell/origins.md, "Microphone".
        .on_permission_request(|webview, kind| {
            let renderer = webview.label() == "main" && webview.url().is_ok_and(|url| is_renderer_url(&url));
            media_permission(renderer, kind)
        })
        // Asynchronous, because the synchronous form runs the whole response on the thread that
        // delivered the request — the same thread the webview draws on — and a cold window asks for
        // more than a hundred module scripts. Each would be a blocking `fs::read` in front of the next
        // request, and under `pnpm dev` a blocking HTTP call to Vite. One thread per request answers
        // them in parallel instead. The ceiling is that it is a thread rather than a pool: fine for
        // the tens of reads a launch makes, and the upgrade if that ever changes is a small pool
        // behind the same responder.
        .register_asynchronous_uri_scheme_protocol(APP_SCHEME, move |ctx, request, responder| {
            let source = match &scheme_dev {
                Some(origin) => Source::DevServer(origin.clone()),
                None => Source::Files(client_root(ctx.app_handle())),
            };
            let port = scheme_port.clone();
            std::thread::spawn(move || {
                let response = if scheme_reset_mode && app_scheme::is_app_authority(request.uri()) && request.uri().path() == "/reset" {
                    reset_stage::page()
                } else {
                    app_scheme::serve(&source, *port.read().unwrap(), &request)
                };
                responder.respond(response)
            });
        })
        // The origin every loaded plugin's UI runs on. Registered here rather than lazily, because a
        // privileged scheme has to exist before the webview that will ask for it does.
        .register_uri_scheme_protocol(PLUGIN_SCHEME, move |_ctx, request| match scheme_frames.read().unwrap().as_ref() {
            Some(frames) => plugin_scheme::serve(frames, &request),
            None => tauri::http::Response::builder().status(503).body(Vec::new()).expect("a bodyless response always builds"),
        })
        .invoke_handler(|invoke: tauri::ipc::Invoke<tauri::Wry>| {
            // Tauri's application ACL grants this list only to the main webview. Check the
            // webview's own top-level URL too before dispatching a native operation, so a
            // future navigation or capability change cannot turn another page into the shell.
            let webview = invoke.message.webview_ref();
            let trusted = webview.label() == "main"
                && webview.url().is_ok_and(|url| is_renderer_url(&url));
            if !trusted {
                invoke.resolver.reject("Desktop commands require the Acorn renderer");
                return true;
            }
            let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
                commands::helper_endpoint,
                commands::pick_folder,
                commands::pick_files,
                commands::save_file,
                external_urls::open_external_url,
                links::take_pending_links,
                commands::reveal_data_folder,
                commands::open_config_file,
                commands::force_quit,
                commands::quit_approved,
                commands::take_pending_quit,
                commands::set_background_mode,
                commands::show_notification,
                commands::set_badge,
                commands::set_window_background,
                cli_install::cli_install_status,
                cli_install::cli_install,
                reset_stage::reset_export,
                reset_stage::reset_complete,
                #[cfg(feature = "agent-automation")]
                webview_diagnostics::webview_diagnostics,
                #[cfg(feature = "agent-automation")]
                webview_diagnostics::webview_trial_delay,
                overlays::overlay_debug_focus,
                overlays::overlay_begin,
                overlays::overlay_update,
                webviews::webview_ensure,
                webviews::webview_bounds,
                webviews::webview_show,
                webviews::webview_hide,
                webviews::webview_load,
                webviews::webview_command,
                webviews::webview_evict,
                webviews::webview_evict_previews,
            ];
            handler(invoke)
        })
        .menu(menu::build)
        .on_menu_event(|app, event| menu::on_menu_event(app.app_handle(), event.id().as_ref()))
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                // While the window is closed, no renderer updates the count. The window still exists
                // here, which the badge call needs.
                tauri::WindowEvent::CloseRequested { .. } => {
                    let _ = window.set_badge_count(None);
                }
                // The child webviews went with the window, and a reopened window starts with none. The
                // renderer went too, but its helper socket can outlive it.
                tauri::WindowEvent::Destroyed => {
                    if let Some(webviews) = window.try_state::<Webviews<tauri::Wry>>() {
                        webviews.dispose();
                    }
                    if let Some(shell) = window.try_state::<Shell>() {
                        if let Some(helper) = shell.helper.lock().ok().as_ref().and_then(|held| held.as_ref()) {
                            helper.command("renderer-closed");
                        }
                    }
                }
                _ => {}
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            links::start(&handle)?;
            if let Some(options) = reset_options.clone() {
                let fixture = options.fixture;
                let state = reset_stage::validate(&handle, options, PACKAGED)
                    .map_err(std::io::Error::other)?;
                handle.manage(state);
                open_reset_window(&handle, fixture)?;
                return Ok(());
            }
            app.manage(Webviews::<tauri::Wry>::default());
            app.manage(tray::Tray::default());
            boot_marks::mark("setup");
            // Deliberately blocking, and short: the helper reports itself ready as soon as it is
            // listening, which is a cache sweep and a socket bind rather than a node boot. There is
            // nothing for the event loop to do in the meantime, and a window opened before the
            // helper existed could not ask which nodes there are.
            match boot(&handle, hidden) {
                Ok((helper, plugin_frames)) => {
                    *helper_port.write().unwrap() = helper.ready.port;
                    *frames.write().unwrap() = Some(plugin_frames);
                    println!("[shell] helper ready on {} under Node {}", helper.ready.port, helper.ready.node_version);
                    if let Some(shell) = handle.try_state::<Shell>() {
                        *shell.helper.lock().unwrap() = Some(helper);
                    }
                    if hidden {
                        tray::sync(&handle, true);
                    } else {
                        if let Some(origin) = dev_server.as_deref() {
                            dev_server::wait_for_entry(origin);
                        }
                        open_window(&handle)?;
                        boot_marks::mark("window built");
                    }
                }
                Err(error) => {
                    // A helper that never became ready. Nothing can reach a node without it, so say
                    // why and quit rather than sit headless in the dock. A node that fails to start
                    // after this point is a different case: the window is already open, and the
                    // helper's crash budget puts the recovery dialog over the shell.
                    handle
                        .dialog()
                        .message(&error)
                        .kind(MessageDialogKind::Error)
                        .title("acorn failed to start")
                        .blocking_show();
                    handle.exit(1);
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the acorn shell failed to build")
        .run(move |app, event| match event {
            // The last window closed, or something called `exit`. `prevent_exit` holds the process
            // while the renderer is asked, or keeps it running in tray mode. No shell means the boot
            // failed, and there is nothing to ask about.
            RunEvent::ExitRequested { api, code, .. } if !reset_mode => {
                let Some(shell) = app.try_state::<Shell>() else { return };
                let keep = shell.keep_node_running.load(Ordering::SeqCst);
                match menu::on_exit_requested(keep, code, shell.quit_approved.load(Ordering::SeqCst)) {
                    menu::OnExit::Exit => {}
                    menu::OnExit::KeepRunning => api.prevent_exit(),
                    menu::OnExit::AskRenderer => {
                        api.prevent_exit();
                        menu::request_quit(app);
                    }
                }
            }
            // A click on the dock icon.
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } if !reset_mode => ensure_window(app),
            // The keyboard, on a window nobody has clicked yet. `open_window` runs in `setup`, before
            // the event loop, so wry makes the webview the window's first responder while macOS has
            // not activated the app; activation can then settle on the window itself, and a first
            // responder that is not the webview means no key reaches the page at all. Ready is the
            // first tick after activation, and the last one before the renderer exists to have a
            // child webview of its own that the focus would be taken from.
            RunEvent::Ready => {
                if let Some(webview) = app.get_webview("main") {
                    let _ = webview.set_focus();
                }
            }
            RunEvent::Exit => {
                // Before the helper, so no child webview is left composited over a window whose
                // process is on its way out.
                if let Some(webviews) = app.try_state::<Webviews<tauri::Wry>>() {
                    webviews.dispose();
                }
                commands::shutdown(app)
            }
            _ => {}
        });
}

/// The scheme handler reads the staged renderer during development and the bundled renderer in a
/// release. Agent automation uses the staged copy so its window exercises the shipped file path.
fn client_root(app: &tauri::AppHandle) -> PathBuf {
    if !PACKAGED {
        return PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist/client");
    }
    app.path().resource_dir().map(|dir| dir.join("client")).unwrap_or_else(|_| PathBuf::from("client"))
}

/// Where the injected bridge and the plugin frames' stylesheet are staged. One directory, because
/// both are renderer-facing assets this shell builds rather than the node's.
fn bridge_dir(app: &tauri::AppHandle) -> PathBuf {
    if PACKAGED {
        app.path().resource_dir().map(|dir| dir.join("bridge")).unwrap_or_default()
    } else {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist/bridge")
    }
}

/// Resolve the two roots, get or create the data key, then start and wait for the helper. The plugin
/// frame handler's inputs come back with it, because this is where both roots are known.
fn boot(app: &tauri::AppHandle, hidden: bool) -> Result<(Helper, Frames), String> {
    let packaged = PACKAGED;
    let path = app.path();

    // The node's data root and the shell's custody root are separate on purpose: fleet.json and the
    // encrypted device tokens belong to this app, not the node. A dev build keeps the custody root
    // beside the checkout's Node root so a developer's fleet is not the installed app's.
    let (data_dir, user_data_dir) = data_roots(
        packaged,
        || path.app_data_dir().map_err(|e| format!("no application data directory: {e}")),
        || std::env::var_os("ACORN_DATA_DIR").map(PathBuf::from),
    )?;
    for dir in [&data_dir, &user_data_dir] {
        std::fs::create_dir_all(dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    }

    // The earliest point both roots exist, which is what the hook needs to know. A panic before this
    // is inside Tauri's own start-up, where there is no window, no helper and nothing to report to
    // (src/crash.rs).
    crash::install(&user_data_dir, app.package_info().version.to_string());

    let staging = if packaged { path.resource_dir().map_err(|e| e.to_string())?.join("helper") } else { PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist/helper") };
    let node = if packaged { bundled_node() } else { bundled_node_for_host() };
    for required in [&node, &staging.join("helper.js"), &staging.join("service.js")] {
        if !required.exists() {
            return Err(format!("{} is missing — run `pnpm run stage` in apps/desktop.", required.display()));
        }
    }

    let bundled_plugins = if packaged {
        path.resource_dir().map_err(|e| e.to_string())?.join("plugins")
    } else {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist/bundled-plugins")
    };

    let frames = Frames::new(&user_data_dir, &bridge_dir(app).join("plugin-frame.css"));

    // Read here rather than inside the handshake, so the marks either side time the keychain alone.
    boot_marks::mark("roots");
    let data_key = keychain::data_key(&user_data_dir, packaged);
    boot_marks::mark("keychain");

    let handle = app.clone();
    let helper = Helper::start(
        Launch {
            node,
            entry: staging.join("helper.js"),
            handshake: Handshake {
                protocol: HELPER_PROTOCOL,
                data_key,
                data_dir: data_dir.to_string_lossy().into_owned(),
                user_data_dir: user_data_dir.to_string_lossy().into_owned(),
                service_entry: staging.join("service.js").to_string_lossy().into_owned(),
                mcp_entry: staging.join("mcp.js").to_string_lossy().into_owned(),
                bundled_plugins_dir: bundled_plugins.exists().then(|| bundled_plugins.to_string_lossy().into_owned()),
                env_files: env_files(app, &data_dir, packaged)?,
                version: app.package_info().version.to_string(),
                is_packaged: packaged,
                app_origin: renderer_origin(MAPPED_SCHEMES).to_string(),
            },
        },
        move |signal| match signal {
            Signal::CrashBudgetExhausted { reason } => {
                tray::set_status(&handle, tray::stopped_text(reason.as_deref()));
                show_recovery(&handle, reason.as_deref())
            }
            Signal::FootprintRequest => footprint::answer(&handle),
            Signal::NodeStatus(status) => tray::set_status(&handle, tray::status_text(&status)),
            Signal::OpenWindow => ensure_window(&handle),
            Signal::Ready(_) => {}
        },
    )?;

    app.manage(Shell {
        helper: Mutex::new(None),
        data_dir,
        user_data_dir,
        quit_approved: AtomicBool::new(false),
        quit_pending: AtomicBool::new(false),
        quit_after_reopen: AtomicBool::new(false),
        // Only a launch in tray mode passes `--hidden`, so the setting is on before any renderer says.
        keep_node_running: AtomicBool::new(hidden),
    });
    Ok((helper, frames))
}

/// The Node's data root and the shell's custody root. A release build never reads `ACORN_DATA_DIR`.
/// Otherwise anyone who can set a packaged app's environment could point it at a root they prepared,
/// with their own Node identity, plugins, and keys. A packaged reset takes its root from the app data
/// directory as well, and fixture resets are debug-only (src/reset_stage.rs), so no release path
/// needs the variable.
fn data_roots(
    packaged: bool,
    app_data: impl FnOnce() -> Result<PathBuf, String>,
    read_data_dir: impl FnOnce() -> Option<PathBuf>,
) -> Result<(PathBuf, PathBuf), String> {
    if packaged {
        let base = app_data()?;
        return Ok((base.join("node"), base));
    }
    let checkout = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../node/.acorn");
    let checkout = development_data_root(checkout, read_data_dir());
    let custody = development_custody_root(&checkout)?;
    Ok((checkout, custody))
}

fn development_data_root(checkout: PathBuf, requested: Option<PathBuf>) -> PathBuf {
    requested
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(checkout)
}

fn development_custody_root(node_root: &Path) -> Result<PathBuf, String> {
    let parent = node_root.parent().ok_or("development Node root has no parent")?;
    let mut name = node_root.file_name().ok_or("development Node root has no name")?.to_os_string();
    name.push("-shell");
    Ok(parent.join(name))
}

/// Where the helper looks for secrets: the build's own file first, then the owner's file in the data
/// directory, which wins. See docs/shell.md, "Startup: data directory, environment, and the singleton
/// lock". A dev build reads the checkout's own `.env`, beside this crate.
fn env_files(app: &tauri::AppHandle, data_dir: &Path, packaged: bool) -> Result<Vec<String>, String> {
    let bundled = if packaged {
        app.path().resource_dir().map_err(|e| e.to_string())?.join(".env")
    } else {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.env")
    };
    Ok([bundled, data_dir.join(".env")].iter().map(|p| p.to_string_lossy().into_owned()).collect())
}

/// The bundled runtime in a packaged build. `externalBin` strips the target triple and stages the
/// binary beside this executable rather than under the other resources. On macOS that is
/// `Contents/MacOS`, which `resource_dir()` does not name. Getting it wrong is invisible until
/// somebody installs the app, which is what `scripts/verify-bundle.mjs` catches.
pub(crate) fn bundled_node() -> PathBuf {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.join(name))).unwrap_or_else(|| PathBuf::from(name))
}

/// The bundled runtime in a dev build, named the way `bundle.externalBin` names it, so dev and
/// packaged disagree about the path and nothing else.
pub(crate) fn bundled_node_for_host() -> PathBuf {
    let triple = std::env::var("ACORN_TARGET_TRIPLE").unwrap_or_else(|_| format!("{}-{}", std::env::consts::ARCH, host_suffix()));
    let extension = if triple.contains("-windows-") { ".exe" } else { "" };
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries").join(format!("node-{triple}{extension}"))
}

fn host_suffix() -> &'static str {
    match std::env::consts::OS {
        "macos" => "apple-darwin",
        "windows" => "pc-windows-msvc",
        _ => "unknown-linux-gnu",
    }
}

/// Open the main window when there isn't one, and otherwise bring it forward. A new window boots a
/// fresh renderer through the startup gate; the helper and the Node are already running.
pub(crate) fn ensure_window(app: &tauri::AppHandle) {
    let window = match app.get_webview_window("main") {
        Some(window) => window,
        None => match open_window(app) {
            Ok(window) => window,
            Err(error) => return eprintln!("[shell] could not open the window: {error}"),
        },
    };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

fn open_window(app: &tauri::AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    let url = format!("{APP_ORIGIN}/").parse().expect("the app origin is a valid url");
    let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::CustomProtocol(url));
    // A macOS title bar that paints the window background instead of the system chrome, so the strip
    // above the app is whichever colour the theme is. The web content stays below it, which is the
    // difference from `Overlay`: no drag region to define and no gap to leave for the traffic
    // lights. `commands::set_window_background` is the other half, because only the page knows the
    // colour. See docs/shell.md, "The renderer bridge".
    #[cfg(target_os = "macos")]
    let builder = builder.title_bar_style(tauri::TitleBarStyle::Transparent).transparent(true);
    builder
        .title("acorn")
        .inner_size(1440.0, 900.0)
        // The colour until the page reports its own, one paint later: the default theme's `--bg`
        // (client-core styles/tokens-theme.css). Wrong for any other theme, and only for that paint.
        .background_color(tauri::webview::Color(0x12, 0x12, 0x12, if cfg!(target_os = "macos") { 0 } else { 0xff }))
        // This is the preload. It runs before any page script, so the host global is installed before
        // the shell mounts and the platform string the seam reads synchronously is already there. A
        // `<script>` tag in the HTML could only approximate both.
        .initialization_script(bridge_script(app))
        // Tauri's own drop handler claims every file drop, so the page's `drop` event never fires and
        // the composer can't attach what was dragged onto it. Nothing here listens for Tauri's events.
        .disable_drag_drop_handler()
        // The bridge hands external links to open_external_url before WebKit's navigation guard.
        // Any request left over must not create a second privileged app window.
        .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
        // Main-frame navigation policy, plus the subframe guard: a plugin frame loads
        // `app-plugin://<hash>`, and nothing else does. GitHub connects by device flow against the
        // node, so nothing legitimate navigates this frame off its own origin. See docs/shell.md,
        // "The plugin frame origin".
        .on_navigation(|url| {
            if is_renderer_url(url) || is_plugin_url(url) {
                return true;
            }
            eprintln!("[shell] blocked navigation: {url}");
            false
        })
        .build()
}

fn open_reset_window(app: &tauri::AppHandle, fixture: bool) -> tauri::Result<()> {
    let url = format!("{APP_ORIGIN}/reset{}", if fixture { "?fixture=1" } else { "" }).parse().expect("the reset URL is valid");
    WebviewWindowBuilder::new(app, "main", WebviewUrl::CustomProtocol(url))
        .title("Acorn reset export")
        .inner_size(640.0, 260.0)
        // Fixture checks use an ephemeral profile, so they cannot clear an installed app's origin.
        .incognito(fixture)
        .on_navigation(|url| url.path() == "/reset" && is_renderer_url(url))
        .build()?;
    Ok(())
}

/// Only the app's own renderer may use the mic, for dictation. The handler can't see which frame
/// asked, so a plugin frame is kept out by having no `allow="microphone"` (PluginFrame.tsx).
fn media_permission(renderer: bool, kind: tauri::webview::PermissionKind) -> tauri::webview::PermissionResponse {
    use tauri::webview::{PermissionKind, PermissionResponse};
    match kind {
        PermissionKind::Microphone if renderer => PermissionResponse::Allow,
        PermissionKind::Microphone | PermissionKind::Camera | PermissionKind::DisplayCapture => PermissionResponse::Deny,
        _ => PermissionResponse::Default,
    }
}

fn is_renderer_url(url: &tauri::Url) -> bool {
    is_renderer_url_for(url, MAPPED_SCHEMES)
}

fn renderer_origin(mapped_schemes: bool) -> &'static str {
    if mapped_schemes { "http://app.localhost" } else { app_scheme::app_origin(false) }
}

fn is_renderer_url_for(url: &tauri::Url, mapped_schemes: bool) -> bool {
    let original = url.scheme() == APP_SCHEME && url.host_str() == Some("acorn");
    let mapped = mapped_schemes && matches!(url.scheme(), "http" | "https") && url.host_str() == Some("app.localhost");
    (original || mapped) && url.port().is_none() && url.username().is_empty() && url.password().is_none()
}

fn is_plugin_url(url: &tauri::Url) -> bool {
    is_plugin_url_for(url, MAPPED_SCHEMES)
}

fn is_plugin_url_for(url: &tauri::Url, mapped_schemes: bool) -> bool {
    let host = match url.scheme() {
        PLUGIN_SCHEME => url.host_str(),
        "http" | "https" if mapped_schemes => url.host_str().and_then(|host| host.strip_prefix("app-plugin.")),
        _ => None,
    };
    host.is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
        && url.port().is_none() && url.username().is_empty() && url.password().is_none()
}

/// The renderer bridge, plus the one value it cannot ask for asynchronously. A missing bundle is not
/// fatal. The window still opens, the seam resolves no groups, and the renderer says it cannot reach
/// a node, which reads better than a black window.
fn bridge_script(app: &tauri::AppHandle) -> String {
    let path = bridge_dir(app).join("bridge.js");
    let bridge = std::fs::read_to_string(&path).unwrap_or_else(|error| {
        eprintln!("[shell] could not read the renderer bridge at {}: {error}", path.display());
        String::new()
    });
    format!("globalThis.__ACORN_PLATFORM__ = {:?}; globalThis.__ACORN_NATIVE_OVERLAYS__ = {};\n{bridge}", tauri_platform(), std::env::var("ACORN_NATIVE_OVERLAYS").as_deref() != Ok("0"))
}

fn tauri_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// The crash budget is spent and the helper has stopped trying. Native, because the shell that would
/// render this is behind the gate it is about to show.
fn show_recovery(app: &tauri::AppHandle, reason: Option<&str>) {
    let Some(shell) = app.try_state::<Shell>() else { return };
    let data_dir = shell.data_dir.clone();
    // Whatever the service said about the last attempt. Most causes name their own fix, such as
    // another node holding this data root, a taken port, or a file the owner cannot read. The
    // messages go to stderr, so this dialog is the only place the owner sees them.
    let because = reason.map(|reason| format!("\n\nThe last attempt failed: {reason}")).unwrap_or_default();
    let answer = app
        .dialog()
        .message(format!(
            "It restarted five times in ten minutes, so acorn stopped trying. Your data is untouched — acorn never creates a fresh data root to recover.{because}\n\n{}",
            data_dir.display()
        ))
        .kind(MessageDialogKind::Error)
        .title("The acorn background service keeps stopping")
        .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom("Retry".into(), "Open data folder".into()))
        .blocking_show();
    if answer {
        // A retry is new information. The owner may have freed the port or fixed permissions, so the
        // helper forgives the spent budget and tries once more.
        if let Ok(held) = shell.helper.lock() {
            if let Some(helper) = held.as_ref() {
                helper.command("retry");
            }
        }
        return;
    }
    // A look-at-it action, not an answer to "what should acorn do now", so it asks again afterwards.
    let _ = tauri_plugin_opener::reveal_item_in_dir(&data_dir);
    let handle = app.clone();
    let reason = reason.map(str::to_string);
    std::thread::spawn(move || show_recovery(&handle, reason.as_deref()));
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Wry maps the app scheme to HTTP on Windows. The URL the window opens, after that mapping, must
    /// be the origin the navigation guard and the helper check, or the guard blocks the first load.
    #[test]
    fn the_window_url_is_the_origin_the_helper_checks() {
        for mapped in [false, true] {
            let window = format!("{}/", app_scheme::app_origin(mapped));
            // Wry's own rewrite: custom_protocol_workaround::apply_uri_work_around.
            let loaded = if mapped { window.replace("app://", "http://app.") } else { window };
            assert!(loaded.starts_with(renderer_origin(mapped)), "{loaded}");
            assert!(is_renderer_url_for(&loaded.parse().unwrap(), mapped), "{loaded}");
        }
        assert_eq!(APP_ORIGIN, app_scheme::app_origin(MAPPED_SCHEMES));
    }

    #[test]
    fn only_the_renderer_gets_the_mic_and_nothing_gets_the_camera() {
        use tauri::webview::{PermissionKind, PermissionResponse};
        assert!(matches!(media_permission(true, PermissionKind::Microphone), PermissionResponse::Allow));
        for renderer in [true, false] {
            assert!(matches!(media_permission(renderer, PermissionKind::Camera), PermissionResponse::Deny));
            assert!(matches!(media_permission(renderer, PermissionKind::DisplayCapture), PermissionResponse::Deny));
        }
        assert!(matches!(media_permission(false, PermissionKind::Microphone), PermissionResponse::Deny));
    }

    #[test]
    fn a_release_build_ignores_the_dev_server_variable() {
        let set = || Some("http://localhost:4319".to_string());
        assert_eq!(dev_server_for(false, set), set());
        assert_eq!(dev_server_for(false, || Some(String::new())), None);
        let packaged = dev_server_for(true, || panic!("a release build must not read ACORN_DEV_SERVER"));
        assert_eq!(packaged, None);
        let csp = app_scheme::renderer_csp(51234, packaged.as_deref());
        assert!(csp.contains("script-src 'self';"), "{csp}");
        assert!(!csp.contains(":4319"), "{csp}");
    }

    #[test]
    fn the_runtime_paths_use_the_host_executable_extension() {
        let name = if cfg!(windows) { "node.exe" } else { "node" };
        assert_eq!(bundled_node().file_name().unwrap(), name);
        let staged = bundled_node_for_host();
        assert_eq!(staged.extension().is_some_and(|ext| ext == "exe"), cfg!(windows));
    }

    #[test]
    fn navigation_accepts_only_exact_renderer_and_hash_plugin_origins() {
        const HASH: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        for (url, native, mapped) in [
            ("app://acorn/index.html", true, true),
            ("http://app.localhost/index.html", false, true),
            ("https://app.localhost/index.html", false, true),
            ("app://acorn.evil/index.html", false, false),
            ("app://acorn:123/index.html", false, false),
            ("http://app.localhost.evil/index.html", false, false),
        ] {
            let url: tauri::Url = url.parse().unwrap();
            assert_eq!(is_renderer_url_for(&url, false), native, "{url}");
            assert_eq!(is_renderer_url_for(&url, true), mapped, "{url}");
        }
        for (url, native, mapped) in [
            (format!("app-plugin://{HASH}/worker.html"), true, true),
            (format!("http://app-plugin.{HASH}/worker.html"), false, true),
            (format!("https://app-plugin.{HASH}/worker.html"), false, true),
            ("app-plugin://acorn/worker.html".to_string(), false, false),
            (format!("http://app-plugin.{HASH}.evil/worker.html"), false, false),
        ] {
            let url: tauri::Url = url.parse().unwrap();
            assert_eq!(is_plugin_url_for(&url, false), native, "{url}");
            assert_eq!(is_plugin_url_for(&url, true), mapped, "{url}");
        }
    }

    #[test]
    fn a_development_data_root_can_be_isolated() {
        let checkout = PathBuf::from("checkout/.acorn");
        assert_eq!(development_data_root(checkout.clone(), None), checkout);
        assert_eq!(
            development_data_root(checkout.clone(), Some(PathBuf::new())),
            checkout
        );
        assert_eq!(
            development_data_root(checkout, Some(PathBuf::from("agent-data"))),
            PathBuf::from("agent-data")
        );
    }

    #[test]
    fn a_release_build_ignores_the_data_dir_variable() {
        let base = PathBuf::from("/Users/a/Library/Application Support/com.acorn.desktop");
        let roots = data_roots(true, || Ok(base.clone()), || panic!("a release build must not read ACORN_DATA_DIR")).unwrap();
        assert_eq!(roots, (base.join("node"), base.clone()));
        let (node, custody) = data_roots(false, || panic!("a debug build has no app data root"), || Some(PathBuf::from("/tmp/agent/data"))).unwrap();
        assert_eq!((node, custody), (PathBuf::from("/tmp/agent/data"), PathBuf::from("/tmp/agent/data-shell")));
    }

    #[test]
    fn development_custody_is_a_sibling_of_the_node_root() {
        let node = PathBuf::from("/tmp/acorn-agent/data");
        assert_eq!(development_custody_root(&node).unwrap(), PathBuf::from("/tmp/acorn-agent/data-shell"));
        assert_eq!(development_custody_root(Path::new("apps/node/.acorn")).unwrap(), PathBuf::from("apps/node/.acorn-shell"));
    }

    /// The one thing a JSON file can get wrong that nothing else would catch. Naming a window in a
    /// capability grants it to every webview in that window, and the main window hosts the preview
    /// pane and plugin webview surfaces, which are pages this app does not write.
    #[test]
    fn no_capability_is_granted_by_window() {
        let capability: serde_json::Value = serde_json::from_str(include_str!("../capabilities/default.json")).expect("the capability file is JSON");
        assert!(capability.get("windows").is_none(), "capabilities must be scoped by webview label, not by window");
        assert_eq!(capability["webviews"], serde_json::json!(["main"]));
    }

    #[test]
    fn desktop_commands_resolve_only_for_the_main_webview() {
        use std::collections::{BTreeMap, BTreeSet};
        use tauri::ipc::{Origin, RuntimeAuthority};
        use tauri_utils::acl::{capability::Capability, manifest::Manifest, resolved::Resolved};

        let manifests: BTreeMap<String, Manifest> = serde_json::from_str(include_str!("../gen/schemas/acl-manifests.json")).unwrap();
        let capabilities: BTreeMap<String, Capability> = serde_json::from_str(include_str!("../gen/schemas/capabilities.json")).unwrap();
        assert!(manifests.contains_key("__app-acl__"), "custom commands must have an application ACL");
        let granted: BTreeSet<_> = manifests["__app-acl__"].permissions["renderer-commands"].commands.allow.iter().cloned().collect();
        let registered: BTreeSet<_> = include_str!("lib.rs")
            .split("tauri::generate_handler![").nth(1).unwrap()
            .split("];").next().unwrap()
            .lines()
            .filter_map(|line| line.trim().split("::").nth(1))
            .map(|name| name.trim_end_matches(',').to_string())
            .collect();
        assert_eq!(granted, registered, "the application ACL must cover every registered command");

        let resolved = Resolved::resolve(&manifests, capabilities, tauri_utils::platform::Target::current()).unwrap();
        assert!(resolved.has_app_acl, "Tauri must enforce ACL checks on local custom commands");
        let authority = RuntimeAuthority::new(manifests, resolved);
        for command in &registered {
            assert!(authority.resolve_access(command, "main", "main", &Origin::Local).is_some(), "main cannot call {command}");
            assert!(authority.resolve_access(command, "main", "acorn-preview-task", &Origin::Local).is_none(), "preview can call {command}");
            // Registered custom schemes, including app-plugin://, resolve as local in Tauri.
            assert!(authority.resolve_access(command, "main", "acorn-plugin-page", &Origin::Local).is_none(), "plugin page can call {command}");
            assert!(authority.resolve_access(command, "main", "main", &Origin::Remote { url: "https://example.com".parse().unwrap() }).is_none(), "remote origin can call {command}");
        }
    }

    /// The three packaging properties that only show up when somebody installs the artifact. See
    /// docs/shell.md, "Build and packaging".
    ///
    /// Leave `signingIdentity` out and Tauri signs nothing: the `.app` carries only the linker's mark
    /// on one binary and seals no resources, and `codesign --verify` says so. Ad-hoc signing is the
    /// floor; a Developer ID replaces the string and notarization joins the same pass. Updater
    /// payloads are signed from the first release even with no endpoint, so turning updates on later
    /// is configuration rather than a re-release. The release job signs them after the build, because
    /// with `createUpdaterArtifacts` on, Tauri refuses to build without the private key.
    #[test]
    fn the_bundle_is_signed_and_its_updater_key_is_built_in() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).expect("the bundle config is JSON");
        assert_eq!(config["bundle"]["macOS"]["signingIdentity"], serde_json::json!("-"), "the macOS bundle must be at least ad-hoc signed");
        assert_eq!(config["bundle"]["createUpdaterArtifacts"], serde_json::json!(false), "a build must not need the updater's private key");
        let pubkey = config["plugins"]["updater"]["pubkey"].as_str().unwrap_or_default();
        assert!(!pubkey.is_empty(), "an updater artifact nothing can verify is worse than none");
    }

    #[test]
    fn the_platform_string_is_the_one_the_seam_expects() {
        // 'darwin' | 'win32' | 'linux', the values `hostPlatform()` documents.
        assert!(["darwin", "win32", "linux"].contains(&tauri_platform()) || cfg!(not(any(target_os = "macos", target_os = "windows", target_os = "linux"))));
    }
}
