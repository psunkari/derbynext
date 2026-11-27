#!/bin/bash

############################################################
# Shell script to install DerbyNet Timer on a raspberry pi.
# We also install RaspiWiFi to make a headless timer
# easier.
############################################################

if [ $USER != "root" ] ; then
    echo Please run with sudo
    exit 1
fi

echo "This operation will install the DerbyNet Timer, configure systemd, and launch RaspiWiFi setup.

Press Ctrl+C to cancel."
read

# Install DerbyNet Timer
wget -q -O- https://jeffpiazza.org/derbynet/debian/jeffpiazza_derbynet.gpg > /usr/share/keyrings/derbynet-archive-keyring.gpg
echo "deb [arch=all signed-by=/usr/share/keyrings/derbynet-archive-keyring.gpg] " \
" https://jeffpiazza.org/derbynet/debian stable main" > /etc/apt/sources.list.d/derbynet.list
apt update
apt install -y derbynet-timer

# DerbyNext drives the track timer itself; there's no separate timer service.
# (The user running DerbyNext needs the dialout group for serial ports.)

# Install RaspiWiFi
apt install -y git python3
git clone https://github.com/jasbur/RaspiWiFi.git
cd RaspiWiFi/
python3 initial_setup.py
cd ../
