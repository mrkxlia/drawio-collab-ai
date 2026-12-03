const n = document.getElementById('name');
  n.value = localStorage.getItem('collab-name') || '';
  document.getElementById('f').onsubmit = e => {
    e.preventDefault();
    localStorage.setItem('collab-name', n.value);
    location.href = '/r/' + encodeURIComponent(document.getElementById('room').value) +
      '?name=' + encodeURIComponent(n.value);
  };
