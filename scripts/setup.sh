#!/bin/bash

# Dotfiles Setup Script
# This script creates symlinks from the dotfiles repository to their proper locations

set -e

DOTFILES_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR="$HOME/.dotfiles_backup_$(date +%Y%m%d_%H%M%S)"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

log_info() {
    echo -e "${BLUE}[INFO]${NC} $1"
}

log_success() {
    echo -e "${GREEN}[SUCCESS]${NC} $1"
}

log_warning() {
    echo -e "${YELLOW}[WARNING]${NC} $1"
}

log_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

backup_existing() {
    local target="$1"
    if [[ -e "$target" ]] && [[ ! -L "$target" ]]; then
        mkdir -p "$BACKUP_DIR"
        log_warning "Backing up existing $target to $BACKUP_DIR"
        mv "$target" "$BACKUP_DIR/"
    elif [[ -L "$target" ]]; then
        log_info "Removing existing symlink: $target"
        rm "$target"
    fi
}

create_symlink() {
    local source="$1"
    local target="$2"
    
    if [[ ! -e "$source" ]]; then
        log_error "Source file does not exist: $source"
        return 1
    fi
    
    # Create parent directory if it doesn't exist
    mkdir -p "$(dirname "$target")"
    
    # Backup existing file/symlink
    backup_existing "$target"
    
    # Create the symlink
    ln -sf "$source" "$target"
    log_success "Created symlink: $target -> $source"
}

# Install pacman packages from packages.txt.
# --needed skips what is already installed, so re-running is cheap.
install_packages() {
    local list
    list=$(grep -vE '^\s*(#|$)' "$DOTFILES_DIR/packages.txt" | sed 's/\s*#.*//')
    log_info "Installing pacman packages"
    # shellcheck disable=SC2086  # word splitting is intended: one arg per package
    sudo pacman -S --needed --noconfirm $list
    log_success "Packages installed"
}

# Install the side-keyboard keyd config into /etc/keyd (root-owned, needs sudo).
# keyd runs as a root system service and starts at boot, before login.
install_keyd_config() {
    local source="$DOTFILES_DIR/config/keyd/default.conf"
    local target="/etc/keyd/default.conf"

    if ! command -v keyd >/dev/null 2>&1; then
        log_warning "keyd not installed, skipping keyd config"
        return 0
    fi

    # Copied, not symlinked: keyd starts at boot and must not depend on $HOME.
    if [[ -f "$target" ]] && ! cmp -s "$source" "$target"; then
        mkdir -p "$BACKUP_DIR"
        log_warning "Backing up existing $target to $BACKUP_DIR"
        sudo cp "$target" "$BACKUP_DIR/keyd-default.conf"
    fi
    sudo install -Dm644 "$source" "$target"

    # Restart keyd automatically if it crashes (stock unit has Restart=no)
    sudo install -Dm644 "$DOTFILES_DIR/config/keyd/keyd.service.d/restart.conf" \
        /etc/systemd/system/keyd.service.d/restart.conf
    sudo systemctl daemon-reload

    # Stop joydev turning keyd's virtual pointer into a phantom joystick (js0)
    sudo install -Dm644 "$DOTFILES_DIR/config/modprobe.d/no-joydev.conf" \
        /etc/modprobe.d/no-joydev.conf

    # Restart, not `keyd reload`: keyd 2.6.0 segfaults on live reload.
    sudo systemctl restart keyd
    log_success "keyd config installed: $target"
}

# Install greetd + tuigreet login screen config (system-wide, needs sudo).
# Copied, not symlinked: the greeter user cannot read $HOME.
install_greetd_config() {
    if ! command -v greetd >/dev/null 2>&1; then
        log_warning "greetd not installed, skipping login screen config"
        return 0
    fi
    sudo install -Dm644 "$DOTFILES_DIR/config/greetd/config.toml" /etc/greetd/config.toml
    # Keep boot messages off the greeter's tty
    sudo install -Dm644 "$DOTFILES_DIR/config/greetd/greetd.service.d/tty.conf" \
        /etc/systemd/system/greetd.service.d/tty.conf
    sudo systemctl daemon-reload
    # Enable only: starting it now would take over tty1 under the running session.
    sudo systemctl enable greetd.service
    log_success "greetd enabled (active after reboot)"
}

# Merge config/kernel/cmdline-extra into /etc/kernel/cmdline (needs sudo).
# GRUB chainloads UKIs, and each UKI embeds /etc/kernel/cmdline at build time.
# /etc/default/grub has no effect here. Rebuild UKIs only when the file changed.
install_kernel_cmdline() {
    local target="/etc/kernel/cmdline"
    local current wanted param

    if [[ ! -f "$target" ]]; then
        log_warning "$target not found (no UKI setup?), skipping kernel cmdline"
        return 0
    fi

    current=$(<"$target")
    wanted="$current"
    while read -r param; do
        # Whole-param match: padding with spaces stops "quiet" matching "rd.quiet".
        # Append, not replace: with a duplicate key the kernel uses the last value.
        if [[ " $wanted " != *" $param "* ]]; then
            wanted+=" $param"
        fi
    done < <(grep -vE '^\s*(#|$)' "$DOTFILES_DIR/config/kernel/cmdline-extra")

    if [[ "$wanted" == "$current" ]]; then
        log_info "Kernel cmdline already up to date"
        return 0
    fi

    # Backup first: a broken cmdline makes every UKI unbootable.
    mkdir -p "$BACKUP_DIR"
    cp "$target" "$BACKUP_DIR/kernel-cmdline"
    printf '%s\n' "$wanted" | sudo tee "$target" >/dev/null
    sudo mkinitcpio -P
    log_success "Kernel cmdline updated, UKIs rebuilt (active after reboot)"
}

# Make the user manager start after, and stop before, /mnt/data (needs sudo).
# Installed for the current UID only, not every user@.service.
install_user_mount_order() {
    local uid
    uid=$(id -u)
    sudo install -Dm644 "$DOTFILES_DIR/config/systemd/system/user@.service.d/mnt-data.conf" \
        "/etc/systemd/system/user@${uid}.service.d/mnt-data.conf"
    # No restart: restarting user@ would kill the session. Shutdown uses it after reload.
    sudo systemctl daemon-reload
    log_success "user@${uid}.service ordered after /mnt/data"
}

# Turn off Wi-Fi power save in NetworkManager (system-wide, needs sudo).
# Power save adds big LAN latency spikes that stall Jellyfin playback.
install_wifi_powersave_config() {
    if ! command -v NetworkManager >/dev/null 2>&1; then
        log_warning "NetworkManager not installed, skipping wifi power save config"
        return 0
    fi
    sudo install -Dm644 "$DOTFILES_DIR/config/NetworkManager/conf.d/wifi-powersave.conf" \
        /etc/NetworkManager/conf.d/wifi-powersave.conf
    # Reload, not restart: applies on next connection activation without dropping Wi-Fi.
    sudo nmcli general reload conf
    log_success "Wi-Fi power save disabled"
}

# pam_faillock limits for hyprlock, sudo and login (needs sudo).
# Copied, not symlinked: PAM reads it as root.
install_faillock_conf() {
    local source="$DOTFILES_DIR/config/security/faillock.conf"
    local target="/etc/security/faillock.conf"

    if [[ -f "$target" ]] && ! cmp -s "$source" "$target"; then
        mkdir -p "$BACKUP_DIR"
        log_warning "Backing up existing $target to $BACKUP_DIR"
        sudo cp "$target" "$BACKUP_DIR/faillock.conf"
    fi
    sudo install -Dm644 "$source" "$target"
    log_success "faillock config installed: $target"
}

# Unlock KWallet at greetd login with the login password (needs sudo).
# Copied, not symlinked: PAM runs as root before $HOME is used.
install_kwallet_pam() {
    local source="$DOTFILES_DIR/config/pam.d/greetd"
    local target="/etc/pam.d/greetd"

    if [[ ! -f /usr/lib/security/pam_kwallet5.so ]]; then
        log_warning "kwallet-pam not installed, skipping KWallet auto unlock"
        return 0
    fi

    if [[ -f "$target" ]] && ! cmp -s "$source" "$target"; then
        mkdir -p "$BACKUP_DIR"
        log_warning "Backing up existing $target to $BACKUP_DIR"
        sudo cp "$target" "$BACKUP_DIR/pam-greetd"
    fi
    sudo install -Dm644 "$source" "$target"

    # pam_kwallet5 opens the wallet named kdewallet, so make that the default.
    kwriteconfig6 --file kwalletrc --group Wallet --key "Default Wallet" kdewallet
    log_success "KWallet auto unlock installed: $target"
}

# Add the user to the gamemode group (needs sudo).
# GameMode's polkit rule lets only this group switch the CPU governor;
# without it gamemoded -t fails with "Governor was not set to performance".
setup_gamemode_group() {
    if ! getent group gamemode >/dev/null; then
        log_warning "gamemode group not found (gamemode not installed?), skipping"
        return 0
    fi
    # Check the group database, not `id`: id shows only this session's groups.
    if id -nG "$USER" | grep -qw gamemode; then
        log_info "$USER already in gamemode group"
        return 0
    fi
    sudo usermod -aG gamemode "$USER"
    log_success "$USER added to gamemode group (active after next login)"
}

# GTK on Wayland reads gsettings (dconf), not settings.ini, so set both.
# Theme needs AUR tokyonight-gtk-theme-git; icons and cursor are in packages.txt.
apply_theme() {
    if ! command -v gsettings >/dev/null 2>&1; then
        log_warning "gsettings not found, skipping theme"
        return 0
    fi
    gsettings set org.gnome.desktop.interface gtk-theme    "Tokyonight-Dark"
    gsettings set org.gnome.desktop.interface icon-theme   "Papirus-Dark"
    gsettings set org.gnome.desktop.interface cursor-theme "breeze_cursors"
    gsettings set org.gnome.desktop.interface cursor-size  24
    gsettings set org.gnome.desktop.interface color-scheme "prefer-dark"
    log_success "GTK theme applied"
}

main() {
     log_info "Setting up dotfiles from $DOTFILES_DIR"

    # Packages first: later steps need keyd, podman, etc.
    install_packages

    # Shell configuration
    create_symlink "$DOTFILES_DIR/config/shell/.bashrc" "$HOME/.bashrc"

    # Hyprland configuration
    create_symlink "$DOTFILES_DIR/config/hypr" "$HOME/.config/hypr"

    # Wallpaper launcher (Hyprland autostart runs it; needs AUR linux-wallpaperengine-git)
    create_symlink "$DOTFILES_DIR/config/bin/wallpaper-start" "$HOME/.local/bin/wallpaper-start"
    create_symlink "$DOTFILES_DIR/config/bin/waybar-gpu-usage" "$HOME/.local/bin/waybar-gpu-usage"

    # Waybar configuration
    create_symlink "$DOTFILES_DIR/config/waybar" "$HOME/.config/waybar"

    # GTK settings (Tokyo Night theme, Papirus icons, Breeze cursor)
    create_symlink "$DOTFILES_DIR/config/gtk-3.0/settings.ini" "$HOME/.config/gtk-3.0/settings.ini"
    create_symlink "$DOTFILES_DIR/config/gtk-4.0/settings.ini" "$HOME/.config/gtk-4.0/settings.ini"

    apply_theme

    # wofi theme (imports ~/.config/waybar/colors.css, so link Waybar first)
    create_symlink "$DOTFILES_DIR/config/wofi" "$HOME/.config/wofi"

    # starship configuration
    create_symlink "$DOTFILES_DIR/config/starship/starship.toml" "$HOME/.config/starship.toml"

    # bat configuration (custom themes need a cache rebuild before BAT_THEME finds them)
    create_symlink "$DOTFILES_DIR/config/bat" "$HOME/.config/bat"
    if command -v bat >/dev/null 2>&1; then
        bat cache --build >/dev/null && log_success "bat theme cache rebuilt"
    else
        log_warning "bat not installed, skipping theme cache build"
    fi

    # Kitty configuration
    create_symlink "$DOTFILES_DIR/config/misc/kitty" "$HOME/.config/kitty"

    # Wget configuration (WGETRC points here, see .bashrc)
    create_symlink "$DOTFILES_DIR/config/misc/wget" "$HOME/.config/wget"

    # Neovim configuration
    create_symlink "$DOTFILES_DIR/config/misc/nvim" "$HOME/.config/nvim"

    # WirePlumber rules (Bluetooth output priority)
    create_symlink "$DOTFILES_DIR/config/wireplumber" "$HOME/.config/wireplumber"

    # Side keyboard remap (system-wide, needs sudo)
    install_keyd_config

    # Login screen on tty1 (system-wide, needs sudo)
    install_greetd_config

    # Quiet boot so messages do not print over the greeter (rebuilds UKIs)
    install_kernel_cmdline

    # Wi-Fi power save off (system-wide, needs sudo)
    install_wifi_powersave_config

    # KWallet unlock at login (system-wide PAM, needs sudo)
    install_kwallet_pam

    # Failed-password lockout (hyprlock, sudo, login)
    install_faillock_conf

    # GameMode CPU governor switch (polkit allows only the gamemode group)
    setup_gamemode_group

    create_symlink "$DOTFILES_DIR/config/jellyfin/jellyfin.container" \
    "$HOME/.config/containers/systemd/jellyfin.container"

    # Stop user containers before /mnt/data unmounts at shutdown
    install_user_mount_order

    # Media stack Podman Quadlets (*.container, media.network)
    for unit in "$DOTFILES_DIR"/config/media-stack/*; do
        create_symlink "$unit" "$HOME/.config/containers/systemd/$(basename "$unit")"
    done

    # Path of Building headless + web UI (http://localhost:8095)
    for unit in pob.build pob.container; do
        create_symlink "$DOTFILES_DIR/config/pob/$unit" "$HOME/.config/containers/systemd/$unit"
    done

    # User services
    create_symlink "$DOTFILES_DIR/config/systemd/user/qbittorrent-nox.service" \
    "$HOME/.config/systemd/user/qbittorrent-nox.service"

    # Session environment (SSH agent socket for systemd user services)
    create_symlink "$DOTFILES_DIR/config/environment.d/ssh-agent.conf" \
    "$HOME/.config/environment.d/10-ssh-agent.conf"

    # Git configuration (if exists)
    if [[ -f "$DOTFILES_DIR/config/git/.gitconfig" ]]; then
        create_symlink "$DOTFILES_DIR/config/git/.gitconfig" "$HOME/.gitconfig"
    fi

       if   command -v systemctl >/dev/null 2>&1; then
            systemctl --user daemon-reload || true
            systemctl --user enable ssh-agent.socket || true
            log_success "ssh-agent.socket enabled"
            systemctl --user enable qbittorrent-nox.service || true
            log_success "qbittorrent-nox.service enabled"
       fi

    log_success "Dotfiles setup completed!"
    
    if [[ -d "$BACKUP_DIR" ]]; then
        log_info "Original files backed up to: $BACKUP_DIR"
    fi
    
    log_info "You may need to restart your shell or run 'source ~/.bashrc' to apply changes"
    # SSH client config (keys are NOT in this repo)
    mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
    create_symlink "$DOTFILES_DIR/config/ssh/config" "$HOME/.ssh/config"
}

# Check if running from the right directory
if [[ ! -f "$DOTFILES_DIR/scripts/setup.sh" ]]; then
    log_error "Please run this script from the dotfiles repository"
    exit 1
fi

main "$@"
