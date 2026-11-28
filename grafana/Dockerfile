FROM python:3.12-alpine AS dashboards
WORKDIR /build
COPY grafana ./grafana
RUN python3 grafana/build-dashboard.py && python3 grafana/build-dashboard.py --occupancy \
    && python3 grafana/build-dashboard.py --counter && python3 grafana/build-dashboard.py --speed

FROM grafana/grafana:13.0.2
USER root
RUN mkdir /opt/dataq-plugins && chown grafana:root /opt/dataq-plugins
USER grafana
ENV GF_PATHS_PLUGINS=/opt/dataq-plugins GF_PLUGINS_PREINSTALL_DISABLED=true
RUN grafana cli --pluginsDir /opt/dataq-plugins plugins install yesoreyeram-infinity-datasource 4.1.8 \
    && grafana cli --pluginsDir /opt/dataq-plugins plugins install volkovlabs-echarts-panel 7.3.0 \
    && grafana cli --pluginsDir /opt/dataq-plugins plugins install marcusolsson-dynamictext-panel 6.3.1
COPY --from=dashboards /build/grafana/provisioning/datasources /etc/grafana/provisioning/datasources
COPY --from=dashboards /build/grafana/provisioning/dashboards /etc/grafana/provisioning/dashboards
