//! redpaw's tray app (ADR 0015): runs the server and opens the board in the default browser. It has
//! no window, and on macOS no dock icon.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod server;

use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};

use server::{Status, Supervisor};
use tauri::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, RunEvent, Wry};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Update, UpdaterExt};

/// Left in the settings folder after the first launch, so later launches start quietly.
const LAUNCHED_MARK: &str = ".tray-launched";

/// The tray's menu items and what they act on.
struct Tray {
    port: u16,
    home: PathBuf,
    supervisor: Arc<Supervisor>,
    status: MenuItem<Wry>,
    update: MenuItem<Wry>,
    autostart: CheckMenuItem<Wry>,
    /// Found by "Check for updates"; the next click installs it.
    pending: Mutex<Option<Update>>,
}

fn main() {
    tauri::Builder::default()
        // first, so a second launch is caught before anything else starts
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| open_board(app)))
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let home = server::home_dir();
            let port = server::port(&home);
            let status = MenuItem::with_id(app, "status", "Starting...", false, None::<&str>)?;
            let update = MenuItem::with_id(app, "update", "Check for updates", true, None::<&str>)?;
            let launch_at_login = app.autolaunch().is_enabled().unwrap_or(false);
            let autostart =
                CheckMenuItem::with_id(app, "autostart", "Launch at login", true, launch_at_login, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &MenuItem::with_id(app, "open", "Open redpaw", true, None::<&str>)?,
                    &status,
                    &PredefinedMenuItem::separator(app)?,
                    &autostart,
                    &update,
                    &MenuItem::with_id(app, "config", "Open config folder", true, None::<&str>)?,
                    &PredefinedMenuItem::separator(app)?,
                    &MenuItem::with_id(app, "quit", "Quit redpaw", true, None::<&str>)?,
                ],
            )?;
            let mut tray = TrayIconBuilder::with_id("redpaw")
                .tooltip("redpaw")
                .menu(&menu)
                .show_menu_on_left_click(true)
                .on_menu_event(on_menu);
            // macOS: a monochrome template image, tinted by the system to match the menu bar.
            // Elsewhere, tray areas can be dark or light, so the colored app icon is kept.
            #[cfg(target_os = "macos")]
            {
                tray = tray
                    .icon(tauri::include_image!("../assets/icon/generated/redpaw-tray.png"))
                    .icon_as_template(true);
            }
            #[cfg(not(target_os = "macos"))]
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;

            let supervisor = Supervisor::new(port, home.clone());
            let mut opened = home.join(LAUNCHED_MARK).exists();
            app.manage(Tray {
                port,
                home,
                supervisor: Arc::clone(&supervisor),
                status,
                update,
                autostart,
                pending: Mutex::new(None),
            });

            let handle = app.handle().clone();
            supervisor.watch(move |status| {
                let tray = handle.state::<Tray>();
                let _ = tray.status.set_text(status_text(status, tray.port));
                // the status line is a button only when there are logs to look at
                let _ = tray.status.set_enabled(*status == Status::Failed);
                if !opened && matches!(status, Status::Running { .. }) {
                    opened = true;
                    let _ = fs::write(tray.home.join(LAUNCHED_MARK), "");
                    open_board(&handle);
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("could not start redpaw")
        .run(|app, event| match event {
            // there is no window whose closing should end the app; only Quit does
            RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
            RunEvent::Exit => {
                if let Some(tray) = app.try_state::<Tray>() {
                    tray.supervisor.stop();
                }
            }
            _ => {}
        });
}

fn status_text(status: &Status, port: u16) -> String {
    match status {
        Status::Starting => "Starting...".into(),
        Status::Running { own, remote } => {
            let mut text = format!("Running on port {port}");
            if !own {
                text.push_str(", started outside the app");
            }
            if *remote {
                text.push_str(", remote access on");
            }
            text
        }
        Status::PortTaken => format!("Port {port} is used by another program"),
        Status::Failed => "Server stopped: click to see the logs".into(),
    }
}

fn on_menu(app: &AppHandle, event: MenuEvent) {
    let tray = app.state::<Tray>();
    match event.id().as_ref() {
        "open" => open_board(app),
        "status" => open_folder(app, tray.home.join("logs")),
        "config" => open_folder(app, tray.home.clone()),
        "autostart" => {
            let launcher = app.autolaunch();
            let _ = if launcher.is_enabled().unwrap_or(false) {
                launcher.disable()
            } else {
                launcher.enable()
            };
            // show what the system has now, whether or not the change went through
            let _ = tray.autostart.set_checked(launcher.is_enabled().unwrap_or(false));
        }
        "update" => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move { check_or_install(app).await });
        }
        "quit" => {
            tray.supervisor.stop();
            app.exit(0);
        }
        _ => {}
    }
}

fn open_board(app: &AppHandle) {
    if let Some(tray) = app.try_state::<Tray>() {
        let _ = app
            .opener()
            .open_url(format!("http://127.0.0.1:{}", tray.port), None::<&str>);
    }
}

fn open_folder(app: &AppHandle, dir: PathBuf) {
    let _ = fs::create_dir_all(&dir);
    let _ = app.opener().open_path(dir.to_string_lossy(), None::<&str>);
}

/// First click: look for an update. Once one is found, the next click installs it and restarts.
async fn check_or_install(app: AppHandle) {
    let tray = app.state::<Tray>();
    let pending = tray.pending.lock().unwrap_or_else(PoisonError::into_inner).take();
    if let Some(update) = pending {
        let _ = tray.update.set_text(format!("Installing {}...", update.version));
        match update.download_and_install(|_, _| {}, || {}).await {
            Ok(()) => {
                tray.supervisor.stop();
                app.restart();
            }
            Err(_) => {
                let _ = tray.update.set_text("Update failed: check again");
            }
        }
        return;
    }
    let found = match app.updater() {
        Ok(updater) => updater.check().await,
        Err(error) => Err(error),
    };
    let text = match found {
        Ok(Some(update)) => {
            let text = format!("Install {} and restart", update.version);
            *tray.pending.lock().unwrap_or_else(PoisonError::into_inner) = Some(update);
            text
        }
        Ok(None) => format!("Up to date ({})", app.package_info().version),
        Err(_) => "Could not check for updates".into(),
    };
    let _ = tray.update.set_text(text);
}
