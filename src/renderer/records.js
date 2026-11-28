(function (global) {
  'use strict';

  function createField(field, values) {
    const wrapper = document.createElement('div');
    wrapper.className = `form-field${field.full ? ' full' : ''}`;
    const label = document.createElement('label');
    label.className = 'form-label';
    label.textContent = field.label;
    if (field.required) {
      const star = document.createElement('span');
      star.className = 'required-star';
      star.textContent = '*';
      label.appendChild(star);
    }
    if (Array.isArray(field.owner) && field.owner.length) {
      const owners = document.createElement('span');
      owners.className = 'owner-badges';
      for (const owner of field.owner) {
        const badge = document.createElement('span');
        badge.className = 'owner-badge';
        badge.textContent = owner;
        owners.appendChild(badge);
      }
      label.appendChild(owners);
    }
    wrapper.appendChild(label);

    const value = values && values[field.key] !== undefined ? values[field.key] : (field.default || '');
    const input = document.createElement(field.textarea ? 'textarea' : 'input');
    if (!field.textarea) input.type = 'text';
    if (field.textarea) input.rows = 4;
    input.className = 'form-input';
    input.name = field.key;
    input.value = value ?? '';
    if (field.description) input.placeholder = field.description;
    wrapper.appendChild(input);

    if (field.description) {
      const hint = document.createElement('div');
      hint.className = 'form-hint';
      hint.textContent = field.description;
      wrapper.appendChild(hint);
    }
    return wrapper;
  }

  function createFormElement(formDefinition, values) {
    const form = document.createElement('form');
    form.className = 'record-form';
    form.dataset.typeId = formDefinition.typeId || '';
    for (const field of formDefinition.fields || []) {
      form.appendChild(createField(field, values));
    }
    return form;
  }

  function collectValues(formElement) {
    const values = {};
    for (const element of formElement.querySelectorAll('[name]')) {
      values[element.name] = element.value;
    }
    return values;
  }

  function validate(formDefinition, values) {
    const missing = [];
    for (const field of formDefinition.fields || []) {
      if (!field.required) continue;
      const value = values[field.key];
      if (value === undefined || String(value).trim() === '') missing.push(field.label);
    }
    return missing;
  }

  function fillValues(formElement, values) {
    for (const element of formElement.querySelectorAll('[name]')) {
      if (values[element.name] !== undefined) element.value = values[element.name];
    }
  }

  const api = { createFormElement, collectValues, validate, fillValues };
  global.SunsetRecords = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
