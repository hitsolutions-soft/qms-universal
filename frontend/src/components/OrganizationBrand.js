import React, { useEffect, useState } from 'react';
import { useSettings } from '../context/SettingsContext';
import {
  pickOrganizationLogoRaw,
  resolveOrganizationLogo,
  resolveOrganizationName
} from '../utils/organizationBranding';
import './OrganizationBrand.css';

/**
 * Shared organization branding mark: uploaded logo (when available) beside the
 * configured organization name. Reuses Admin Settings logo/name — no local upload.
 * On missing logo or load failure, shows the name only (no broken-image icon).
 */
const OrganizationBrand = ({
  className = '',
  nameClassName = '',
  logoClassName = '',
  subtitle = null,
  subtitleClassName = '',
  nameAs = 'div',
  settings: settingsOverride = null,
  showSubtitle = true
}) => {
  const { settings: contextSettings } = useSettings();
  const settings = settingsOverride || contextSettings;
  const organizationName = resolveOrganizationName(settings);
  const logoRaw = pickOrganizationLogoRaw(settings);
  const logoSrc = resolveOrganizationLogo(logoRaw);
  const [logoFailed, setLogoFailed] = useState(false);

  useEffect(() => {
    setLogoFailed(false);
  }, [logoSrc]);

  const showLogo = Boolean(logoSrc) && !logoFailed;
  const NameTag = nameAs === 'h1' ? 'h1' : 'div';

  return (
    <div
      className={`qms-org-brand ${className}`.trim()}
      aria-label="Organization"
    >
      {showLogo ? (
        <img
          className={`qms-org-brand-logo ${logoClassName}`.trim()}
          src={logoSrc}
          alt=""
          draggable="false"
          onError={() => setLogoFailed(true)}
        />
      ) : null}
      <div className="qms-org-brand-copy">
        <NameTag className={`qms-org-brand-name ${nameClassName}`.trim()}>
          {organizationName}
        </NameTag>
        {showSubtitle && subtitle ? (
          <span className={`qms-org-brand-subtitle ${subtitleClassName}`.trim()}>
            {subtitle}
          </span>
        ) : null}
      </div>
    </div>
  );
};

export default OrganizationBrand;
